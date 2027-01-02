// End-to-end: a page of the window sends it to Lazurio Auth with a redirect, as the Overview and the
// Environments do. Chromium reads the cookies of a redirected request before the app's hand-over
// (WindowSignIn.beforeRequest) has set them, so the visit has to start anew. The joint test with a
// real Keycloak found it; a page loaded at Auth's address directly does not show it. Then another
// account signs in without a sign-out, and nothing of the first one stays in the window. Last, the
// window's storage cannot be cleared: the window opens nothing until it can.
// A local HTTPS server plays the Overview and Auth, both below names the guard knows as Lazurio's
// and that exist nowhere else.
// @effect-diagnostics-next-line nodeBuiltinImport:off - Auth for the person's browser, over plain HTTP.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTPS server plays the sites.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterAll, afterEach, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { selfSigned } from "./certificate.ts";
import { coverIs } from "./cover.ts";
import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const OVERVIEW = "https://overview.e2e.lazurio.io";
const AUTH = "https://auth.e2e.lazurio.io";
const ISSUER = `${AUTH}/realms/workspace`;
const HANDOVER_SCOPE = "lazurio-session-handover";
const SCOPE = `openid lazurio-device-entry lazurio-network-directory ${HANDOVER_SCOPE}`;

let server: NodeHttps.Server;
// Auth as the person's browser reaches it: the names above exist only inside the app.
let browserAuth: NodeHttp.Server;
let browserAuthOrigin: string;
let rules: Array<string>;
let userData: string;
let app: ElectronApplication;
const output: Array<string> = [];
// Who signs in next in the person's browser, and the nonce of that sign-in.
let person = "ada";
let nonce = "";
let handovers = 0;
// Each visit of the Overview's sign-in at Auth: whose cookie it carried.
const visits: Array<string> = [];
// Each request the Overview got: whose cookie it carried.
const overviews: Array<string> = [];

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
  const json = (value: unknown) => {
    response.writeHead(200, { "content-type": "application/json" });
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
    // The Overview's own cookie outlives a new sign-in at Auth, as every page's does.
    case "GET overview/callback":
      return redirect("/", [
        `overview=${url.searchParams.get("code") ?? ""}; Path=/; Secure; HttpOnly; Max-Age=600`,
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
      return json({
        ...(body.get("grant_type") === "authorization_code"
          ? { id_token: token({ aud: "lazurio-app", nonce }) }
          : {}),
        access_token: token({ aud: scope, scope }),
        token_type: "Bearer",
        expires_in: 300,
        refresh_token: `refresh-${person}`,
        scope,
      });
    }
    case "POST auth/realms/workspace/lazurio-session-handover/session":
      handovers += 1;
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

// What the window's page says once it says it.
const windowSays = (text: string): Promise<void> =>
  app.evaluate(async ({ BaseWindow }, wanted) => {
    const view = BaseWindow.getAllWindows()
      .flatMap((window) => window.contentView.children.slice(1))
      .find((child): child is Electron.WebContentsView => "webContents" in child);
    if (view === undefined) throw new Error("no remote view");
    const contents = view.webContents;
    const says = async () =>
      !contents.isLoading() &&
      ((await contents.executeJavaScript("document.body.innerText")) as string) === wanted;
    if (await says()) return;
    await new Promise<void>((resolve) => {
      const check = () =>
        void says().then((said) => {
          if (!said) return;
          contents.off("did-stop-loading", check);
          resolve();
        });
      contents.on("did-stop-loading", check);
      check();
    });
  }, text);

// Playwright's call can interrupt the app's code inside an event that Electron emits while it
// replaces a page (the focus of the next one, on macOS), and a load started there ends the app. So
// the load waits for the event loop's next turn, as one that a person causes.
const loadInWindow = (address: string) =>
  app.evaluate(async ({ BaseWindow }, url) => {
    const view = BaseWindow.getAllWindows()
      .flatMap((window) => window.contentView.children.slice(1))
      .find((child): child is Electron.WebContentsView => "webContents" in child);
    if (view === undefined) throw new Error("no remote view");
    await new Promise<void>((resolve, reject) => {
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- one turn, no clock
      setImmediate(() => void view.webContents.loadURL(url).then(resolve, reject));
    });
  }, address);

// The person signs the app in: their browser follows Auth back to the app's loopback.
const signIn = async (who: string) => {
  person = who;
  const from = output.join("").length;
  const strip = await localPage(app, "view=tabs");
  const signedIn = strip.evaluate(() => window.lazurio.signIn());
  const address = await new Promise<string>((resolve) => {
    const check = () => {
      const found = /lazurio-app-e2e system-browser (\S+)\n/u.exec(output.join("").slice(from));
      if (found?.[1] === undefined) return;
      app.process().stdout?.off("data", check);
      resolve(found[1]);
    };
    app.process().stdout?.on("data", check);
    check();
  });
  // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app and Effect.
  const answer = await fetch(address.replace(AUTH, browserAuthOrigin), { redirect: "manual" });
  // @effect-diagnostics-next-line globalFetch:off - The same browser, back at the app's loopback.
  await fetch(answer.headers.get("location") ?? "");
  await signedIn;
};

// `before`: arguments that come before the app's own.
const start = async (...before: ReadonlyArray<string>) => {
  app = await _electron.launch({
    args: [
      ...before,
      `--host-resolver-rules=${rules.join(", ")}`,
      "--ignore-certificate-errors",
      NodePath.resolve(import.meta.dirname, ".."),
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
  app.process().stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  await localPage(app, "view=tabs");
  // The main process asks Auth with Node's fetch, which --host-resolver-rules does not reach;
  // Chromium's knows the names of this test. A signed-out app has asked for nothing yet.
  await app.evaluate(({ net }) => {
    globalThis.fetch = (input, init) =>
      net.fetch(input instanceof URL ? input.toString() : input, init);
  });
};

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
  rules = [...names.map((name) => `MAP ${name} 127.0.0.1:${address.port}`), "MAP * ~NOTFOUND"];
  userData = temporaryUserData();
  await start();
});

afterAll(async () => {
  await app?.close();
  removeUserData(userData);
  for (const each of [server, browserAuth]) {
    each?.closeAllConnections();
    await new Promise<void>((resolve) => each?.close(() => resolve()));
  }
});

// The step a test is at, so a wait that did not end says which one it was. The app's lines carry no
// token.
let step = "not named";
afterEach((context) => {
  if (context.task.result?.state !== "fail") return;
  process.stderr.write(
    `failed at: ${step}; overviews ${overviews.join()}; visits ${visits.join()}; handovers ${handovers}\n${output.join("").slice(-3000)}\n`,
  );
});

describe("Lazurio App handing its sign-in to a page that Lazurio Auth's sign-in was sent to", () => {
  it("signs the redirected page in with one hand-over", async () => {
    await windowSays("sign-in page");
    await signIn("ada");
    // The page that waited at Auth's sign-in goes to the first page, signed in.
    await windowSays("overview of ada");
    // The window lost its cookies, as after the person cleared them or the page's own ran out.
    await app.evaluate(({ session }) =>
      session.fromPartition("persist:lazurio-remote").clearStorageData({ storages: ["cookies"] }),
    );
    handovers = 0;
    visits.length = 0;
    await loadInWindow(`${OVERVIEW}/`);
    await windowSays("overview of ada");
    assert.deepStrictEqual(visits, ["ada"]);
    assert.strictEqual(handovers, 1);
    // A page loaded at Auth's sign-in directly, without its cookie and with it.
    const address = `${ISSUER}/protocol/openid-connect/auth?client_id=overview`;
    await app.evaluate(
      ({ session }, url) =>
        session.fromPartition("persist:lazurio-remote").cookies.remove(url, "KEYCLOAK_IDENTITY"),
      `${ISSUER}/`,
    );
    await loadInWindow(address);
    await windowSays("overview of ada");
    assert.deepStrictEqual(visits, ["ada", "ada"]);
    assert.strictEqual(handovers, 2);
    await loadInWindow(address);
    await windowSays("overview of ada");
    assert.deepStrictEqual(visits, ["ada", "ada", "ada"]);
    assert.strictEqual(handovers, 2);
  });

  it("leaves nothing of the first account to another one that signs in without a sign-out", async () => {
    await signIn("ben");
    await windowSays("overview of ben");
  });

  // The window's page is empty, with no way back to the one before.
  const pageIsGone = () =>
    app.evaluate(async ({ BaseWindow }) => {
      const view = BaseWindow.getAllWindows()
        .flatMap((window) => window.contentView.children.slice(1))
        .find((child): child is Electron.WebContentsView => "webContents" in child);
      if (view === undefined) throw new Error("no remote view");
      const contents = view.webContents;
      const gone = () =>
        !contents.isLoading() &&
        contents.getURL() === "about:blank" &&
        !contents.navigationHistory.canGoBack();
      while (!gone()) {
        await new Promise<void>((resolve) => {
          contents.once("did-stop-loading", () => setImmediate(resolve));
        });
      }
    });

  // The page is gone, the app's own says why, and nothing of the window reaches a site.
  const windowIsShut = async (when: string) => {
    step = `${when}: the cover`;
    const shown = await coverIs(app, { visible: true, problem: "sign-in-left" });
    assert.isFalse(shown.remoteVisible);
    step = `${when}: a page asked for`;
    await loadInWindow(`${OVERVIEW}/`).catch(() => undefined);
    await loadInWindow(`${ISSUER}/protocol/openid-connect/auth?client_id=overview`).catch(
      () => undefined,
    );
    step = `${when}: the cover after it`;
    await coverIs(app, { visible: true, problem: "sign-in-left" });
    assert.deepStrictEqual(overviews, []);
    assert.deepStrictEqual(visits, []);
    assert.strictEqual(handovers, 0);
  };

  it("shuts the window after a sign-out whose clearing fails, also for the next account", async () => {
    await app.evaluate(({ session }) => {
      session.fromPartition("persist:lazurio-remote").clearStorageData = () =>
        Promise.reject(new Error("the test's storage stays"));
    });
    overviews.length = 0;
    visits.length = 0;
    handovers = 0;
    // The page refuses to leave, as one with unsaved work does. It counts after a person's act.
    await app.evaluate(async ({ BaseWindow }) => {
      const view = BaseWindow.getAllWindows()
        .flatMap((window) => window.contentView.children.slice(1))
        .find((child): child is Electron.WebContentsView => "webContents" in child);
      await view?.webContents.executeJavaScript(
        "addEventListener('beforeunload', (event) => event.preventDefault())",
        true,
      );
    });
    const strip = await localPage(app, "view=tabs");
    step = "the sign-out";
    await strip.evaluate(() => window.lazurio.signOut());
    step = "the page gone";
    await pageIsGone();
    await windowIsShut("signed out");
    step = "the next account's sign-in";
    await signIn("cyril");
    await windowIsShut("another account");
  });

  it("keeps the window shut after a restart, and opens it once the clearing works", async () => {
    step = "the quit";
    await app.close();
    step = "the restart";
    await start("--require", NodePath.join(import.meta.dirname, "stuck-storage.ts"));
    await windowIsShut("restarted");
    const retry = async () => {
      const cover = await localPage(app, "problem=sign-in-left");
      await cover.locator('[data-action="page-retry"]').click();
    };
    // A try that fails leaves it shut.
    step = "a try that fails";
    await retry();
    await windowIsShut("tried again");
    await app.evaluate(({ session }) => {
      Reflect.deleteProperty(session.fromPartition("persist:lazurio-remote"), "clearStorageData");
    });
    step = "a try that works";
    await retry();
    await windowSays("overview of cyril");
    assert.notInclude(overviews, "ben");
    assert.notInclude(visits, "ben");
  });
});
