// End-to-end: a signed-in app starts while Lazurio Auth answers late, refuses, or not at all. The
// window shows before the hand-over of the app's sign-in (WindowSignIn.ts) ends and its page waits
// for it, whatever the person presses meanwhile. A session that ended leaves nothing of itself in
// the window: the page's own cookie, which outlives a restart, is never sent again. A quit during
// the hand-over keeps the refresh token that Auth rotated. A local HTTPS server plays the Overview
// and Auth, both below names the guard knows as Lazurio's and that exist nowhere else.
// @effect-diagnostics-next-line nodeBuiltinImport:off - Auth for the person's browser, over plain HTTP.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTPS server plays the sites.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterAll, afterEach, assert, beforeAll, beforeEach, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { selfSigned } from "./certificate.ts";
import { coverIs } from "./cover.ts";
import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const OVERVIEW = "https://overview.e2e.lazurio.io";
const AUTH = "https://auth.e2e.lazurio.io";
const ISSUER = `${AUTH}/realms/workspace`;
const SCOPE = "openid lazurio-device-entry lazurio-network-directory lazurio-session-handover";

let server: NodeHttps.Server;
let browserAuth: NodeHttp.Server;
let browserAuthOrigin: string;
let rules: string;
let userData: string;
let app: ElectronApplication;
let person = "ada";
let nonce = "";
// The refresh token Auth accepts, new after each use; none once the session was revoked.
let refreshToken: string | undefined;
let rotations = 0;
// What a hand-over's token waits for before Auth answers it.
let answers: Promise<void> = Promise.resolve();
// Resolves when a hand-over's token is asked for.
let asked = Promise.withResolvers<void>();
// Each request the Overview got: whose cookie it carried; and each visit of its sign-in at Auth.
const overviews: Array<string> = [];
const visits: Array<string> = [];

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const token = (claims: Record<string, unknown>) =>
  [
    segment({ alg: "none", typ: "JWT" }),
    segment({
      iss: ISSUER,
      azp: "lazurio-app",
      sub: person,
      iat: 1_600_000_000,
      exp: 4_102_444_800,
      ...claims,
    }),
    "",
  ].join(".");

const readBody = (request: NodeHttp.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

const serve = async (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
  const url = new URL(request.url ?? "/", `https://${request.headers.host}`);
  const body = new URLSearchParams(await readBody(request));
  const cookie = (name: string) =>
    new RegExp(`(?:^|; )${name}=([^;]*)`, "u").exec(request.headers.cookie ?? "")?.[1];
  const json = (value: unknown, status = 200) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
  };
  const page = (text: string) => {
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    response.end(`<!doctype html><title>Page</title><p>${text}</p>`);
  };
  const redirect = (location: string, cookies: ReadonlyArray<string> = []) => {
    response.writeHead(302, { location, "set-cookie": [...cookies] });
    response.end();
  };
  const site = url.hostname === new URL(OVERVIEW).hostname ? "overview" : "auth";
  switch (`${request.method} ${site}${url.pathname}`) {
    case "GET overview/": {
      const signedIn = cookie("overview");
      overviews.push(signedIn ?? "nobody");
      return signedIn === undefined
        ? redirect(`${ISSUER}/protocol/openid-connect/auth?client_id=overview`)
        : page(`overview of ${signedIn}`);
    }
    // The Overview's own cookie outlives a restart, as every page's does.
    case "GET overview/callback":
      return redirect("/", [
        `overview=${url.searchParams.get("code") ?? ""}; Path=/; Secure; HttpOnly; Max-Age=6000`,
      ]);
    case "GET auth/realms/workspace/.well-known/openid-configuration":
      return json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`,
        token_endpoint: `${ISSUER}/protocol/openid-connect/token`,
        revocation_endpoint: `${ISSUER}/protocol/openid-connect/revoke`,
        scopes_supported: SCOPE.split(" "),
      });
    case "GET auth/realms/workspace/protocol/openid-connect/auth": {
      if (url.searchParams.get("client_id") === "overview") {
        const identity = cookie("KEYCLOAK_IDENTITY");
        visits.push(identity ?? "nobody");
        return identity === undefined
          ? page("sign-in page")
          : redirect(`${OVERVIEW}/callback?code=${identity}`);
      }
      nonce = url.searchParams.get("nonce") ?? "";
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", "code");
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      return redirect(back.toString());
    }
    case "POST auth/realms/workspace/protocol/openid-connect/token": {
      const scope = body.get("scope") ?? SCOPE;
      const refreshes = body.get("grant_type") === "refresh_token";
      if (refreshes) {
        asked.resolve();
        await answers;
        if (body.get("refresh_token") !== refreshToken)
          return json({ error: "invalid_grant" }, 400);
      }
      rotations += 1;
      refreshToken = `refresh-${rotations}`;
      return json({
        ...(refreshes ? {} : { id_token: token({ aud: "lazurio-app", nonce }) }),
        access_token: token({ aud: scope, scope }),
        token_type: "Bearer",
        expires_in: 300,
        refresh_token: refreshToken,
        scope,
      });
    }
    case "POST auth/realms/workspace/lazurio-session-handover/session":
      response.writeHead(204, {
        "set-cookie": `KEYCLOAK_IDENTITY=${person}; Path=/realms/workspace/; SameSite=None; Secure; HttpOnly`,
      });
      response.end();
      return;
    default:
      response.writeHead(404);
      response.end();
  }
};

// `argument`: one more argument of the app's own; `script`: one more loaded before its code.
const start = async ({ argument, script }: { argument?: string; script?: string } = {}) => {
  app = await _electron.launch({
    args: [
      "--require",
      NodePath.join(import.meta.dirname, "net-fetch.ts"),
      `--host-resolver-rules=${rules}`,
      "--ignore-certificate-errors",
      ...(script === undefined ? [] : ["--require", NodePath.join(import.meta.dirname, script)]),
      NodePath.resolve(import.meta.dirname, ".."),
      ...(argument === undefined ? [] : [argument]),
    ],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: `${OVERVIEW}/`,
      LAZURIO_APP_E2E_AUTH_ISSUER: ISSUER,
    },
  });
  return localPage(app, "view=tabs");
};

// The window's tabs, once each says the text.
const tabsSay = (text: string): Promise<number> =>
  app.evaluate(async ({ webContents }, wanted) => {
    const pages = webContents
      .getAllWebContents()
      .filter((each) => !each.getURL().startsWith("lazurio-app:"));
    for (const contents of pages) {
      const says = async () =>
        contents.getURL() !== "" &&
        !contents.isLoading() &&
        ((await contents.executeJavaScript("document.body.innerText")) as string) === wanted;
      while (!(await says())) {
        await new Promise<void>((resolve) =>
          contents.once("did-stop-loading", () => setImmediate(resolve)),
        );
      }
    }
    return pages.length;
  }, text);

const windowShows = () =>
  app.evaluate(async ({ BaseWindow }) => {
    const window = BaseWindow.getAllWindows()[0];
    if (window === undefined) throw new Error("no window");
    if (!window.isVisible()) {
      await new Promise<void>((resolve) => window.once("show", () => resolve()));
    }
  });

beforeAll(async () => {
  const names = [new URL(OVERVIEW).hostname, new URL(AUTH).hostname];
  const answer: NodeHttp.RequestListener = (request, response) => {
    serve(request, response).catch(() => {
      response.writeHead(500);
      response.end();
    });
  };
  server = NodeHttps.createServer(selfSigned(names), answer);
  browserAuth = NodeHttp.createServer(answer);
  for (const each of [server, browserAuth]) {
    await new Promise<void>((resolve) => each.listen(0, "127.0.0.1", resolve));
  }
  const address = server.address();
  const browserAddress = browserAuth.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  if (browserAddress === null || typeof browserAddress === "string") throw new Error("no port");
  browserAuthOrigin = `http://127.0.0.1:${browserAddress.port}`;
  rules = [...names.map((name) => `MAP ${name} 127.0.0.1:${address.port}`), "MAP * ~NOTFOUND"].join(
    ", ",
  );
});

afterAll(async () => {
  for (const each of [server, browserAuth]) {
    each?.closeAllConnections();
    await new Promise<void>((resolve) => each?.close(() => resolve()));
  }
});

// The person signs the app in: their browser follows Auth back to the app's loopback.
const signIn = async (who: string) => {
  person = who;
  const strip = await localPage(app, "view=tabs");
  const address = app.evaluateHandle(({ app: _electronApp }) => {
    const { promise, resolve } = Promise.withResolvers<string>();
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array, ...rest: Array<never>) => {
      const found = /lazurio-app-e2e system-browser (\S+)/u.exec(chunk.toString());
      if (found?.[1] !== undefined) resolve(found[1]);
      return write(chunk, ...rest);
    }) as typeof process.stdout.write;
    return { promise };
  });
  const opened = await address;
  const signedIn = strip.evaluate(() => window.lazurio.signIn());
  const url = await opened.evaluate(({ promise }) => promise);
  // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app and Effect.
  const answer = await fetch(url.replace(AUTH, browserAuthOrigin), { redirect: "manual" });
  // @effect-diagnostics-next-line globalFetch:off - The same browser, back at the app's loopback.
  await fetch(answer.headers.get("location") ?? "");
  await signedIn;
};

// Each test begins with an app that Ada signed in, whose window showed her Overview, and that quit.
beforeEach(async () => {
  answers = Promise.resolve();
  userData = temporaryUserData();
  await start();
  await tabsSay("sign-in page");
  await signIn("ada");
  await tabsSay("overview of ada");
  await app.close();
  overviews.length = 0;
  visits.length = 0;
  asked = Promise.withResolvers<void>();
});

afterEach(async () => {
  await app?.close();
  removeUserData(userData);
});

describe("Lazurio App whose sign-in is handed over while it starts", () => {
  it("shows its window at once, and no page before the hand-over, whatever the person presses", async () => {
    const late = Promise.withResolvers<void>();
    answers = late.promise;
    const strip = await start();
    await windowShows();
    await asked.promise;
    await strip.locator('.tabs__dot[data-loading="true"]').waitFor();
    // Reload, a new tab, Back to the Overview and Retry.
    await strip.evaluate(async () => {
      await window.lazurio.tabs.command({ _tag: "Reload" });
      await window.lazurio.tabs.command({ _tag: "New" });
      await window.lazurio.firstPage();
      await window.lazurio.retryPage();
    });
    assert.deepStrictEqual(overviews, []);
    late.resolve();
    assert.strictEqual(await tabsSay("overview of ada"), 2);
    assert.deepStrictEqual(overviews, ["ada", "ada"]);
  });

  it("keeps a window hidden that starts hidden, and hands the sign-in over all the same", async () => {
    await start({ argument: "--hidden" });
    await tabsSay("overview of ada");
    await asked.promise;
    assert.isFalse(
      await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0]?.isVisible()),
    );
  });

  it("loads the page without the hand-over when Auth does not answer in 5 seconds", async () => {
    const never = Promise.withResolvers<void>();
    answers = never.promise;
    await start();
    await windowShows();
    // Its own cookie still signs it in, as before.
    await tabsSay("overview of ada");
    never.resolve();
  });

  it("never sends the page's cookie of a session that Auth has revoked", async () => {
    refreshToken = undefined;
    await start();
    await tabsSay("sign-in page");
    assert.deepStrictEqual(overviews, ["nobody"]);
    assert.deepStrictEqual(visits, ["nobody"]);
  });

  it("shows nothing of an account that signs out during the hand-over", async () => {
    const late = Promise.withResolvers<void>();
    answers = late.promise;
    const strip = await start();
    await asked.promise;
    await strip.evaluate(() => window.lazurio.signOut());
    late.resolve();
    await tabsSay("sign-in page");
    assert.deepStrictEqual(overviews, ["nobody"]);
    assert.deepStrictEqual(visits, ["nobody"]);
  });

  it("shows nothing of the first account when another one signs in during the hand-over", async () => {
    const late = Promise.withResolvers<void>();
    answers = late.promise;
    await start();
    await asked.promise;
    await signIn("ben");
    late.resolve();
    await tabsSay("overview of ben");
    assert.notInclude(overviews, "ada");
    assert.notInclude(visits, "ada");
  });

  it("shuts the window when a revoked session's storage cannot be cleared", async () => {
    refreshToken = undefined;
    await start({ script: "stuck-storage.ts" });
    await coverIs(app, { visible: true, problem: "sign-in-left" });
    assert.deepStrictEqual(overviews, []);
    assert.deepStrictEqual(visits, []);
  });

  it("keeps the refresh token that Auth rotated while the person quit", async () => {
    const late = Promise.withResolvers<void>();
    answers = late.promise;
    await start();
    await asked.promise;
    const quitting = await app.evaluateHandle(({ app: electronApp }) => ({
      asked: new Promise<void>((resolve) => electronApp.once("before-quit", () => resolve())),
    }));
    const closed = app.close();
    await quitting.evaluate(({ asked: quit }) => quit);
    late.resolve();
    await closed;
    answers = Promise.resolve();
    overviews.length = 0;
    await start();
    await tabsSay("overview of ada");
    assert.deepStrictEqual(overviews, ["ada"]);
  });
});
