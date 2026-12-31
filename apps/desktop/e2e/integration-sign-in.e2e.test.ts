// End-to-end: a page of an Environment's Integrations hands a sign-in to the app
// (IntegrationSignIn.ts, Lazurio/LazurioPlatform#1633). The app stops the page's navigation, opens
// the service in the system's browser, takes the return at its own loopback port and delivers it to
// the Environment with the window's session. The page stays and learns nothing of it. Then what the
// app does not take over: a script without the person's click and a page of another Environment.
// A local HTTPS server plays the Environments and Lazurio Auth, below names the guard knows as
// Lazurio's and that exist nowhere else.
// @effect-diagnostics-next-line nodeBuiltinImport:off - Auth for the person's browser, over plain HTTP.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTPS server plays the sites.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterAll, afterEach, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication, type Page } from "playwright-core";

import { selfSigned } from "./certificate.ts";
import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const HOME = "https://launchpad.one.e2e.lazurio.io";
const OTHER = "https://launchpad.two.e2e.lazurio.io";
const AUTH = "https://auth.e2e.lazurio.io";
const ISSUER = `${AUTH}/realms/workspace`;
const SCOPE = "openid lazurio-device-entry lazurio-network-directory";
const SERVICE = "https://service.example.test/authorize";
const PATH = "/api/integrations/app-return";
const session = (digit: number) => String(digit).repeat(32);
const CODE = "code-canary-1633";

let server: NodeHttps.Server;
let browserAuth: NodeHttp.Server;
let browserAuthOrigin: string;
let userData: string;
let app: ElectronApplication;
let nonce = "";
const output: Array<string> = [];

interface Got {
  readonly route: string;
  readonly origin: string | undefined;
  readonly site: string | undefined;
  readonly cookie: string | undefined;
  readonly body: Record<string, unknown>;
}
const got: Array<Got> = [];
const arrivals = new Set<() => void>();
// The Environment's request for the route, once it has come.
const arrived = (route: string, id: string): Promise<Got> =>
  new Promise((resolve) => {
    const check = () => {
      const found = got.find((one) => one.route === route && one.body["session"] === id);
      if (found === undefined) return;
      arrivals.delete(check);
      resolve(found);
    };
    arrivals.add(check);
    check();
  });

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const token = (claims: Record<string, unknown>) =>
  [
    segment({ alg: "none", typ: "JWT" }),
    segment({
      iss: ISSUER,
      azp: "lazurio-app",
      sub: "e2e-person",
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
  const body = await readBody(request);
  const json = (value: unknown, status = 200) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
  };
  if (url.hostname !== new URL(AUTH).hostname && !url.pathname.startsWith("/realms/")) {
    if (request.method === "GET" && url.pathname.startsWith("/integrations")) {
      response.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": "gateway=window-session; Path=/; Secure; HttpOnly; SameSite=Lax",
      });
      response.end(
        `<!doctype html><title>Integrations</title><button>Connect</button><script>
          const target = new URLSearchParams(location.search).get("to");
          document.querySelector("button").onclick = () => location.assign(target);
        </script>`,
      );
      return;
    }
    const parsed = body === "" ? {} : (JSON.parse(body) as Record<string, unknown>);
    got.push({
      route: `${request.method} ${url.pathname}`,
      origin: request.headers.origin,
      site: request.headers["sec-fetch-site"]?.toString(),
      cookie: request.headers.cookie,
      body: request.method === "GET" ? { session: url.searchParams.get("session") } : parsed,
    });
    for (const check of arrivals) check();
    switch (`${request.method} ${url.pathname}`) {
      case `POST ${PATH}/start`: {
        const target = new URL(SERVICE);
        target.searchParams.set(
          "redirect_uri",
          `http://localhost:${String(parsed["port"])}/api/oauth/callback`,
        );
        target.searchParams.set("state", "state-1633");
        return json({ url: target.toString(), state: "state-1633" });
      }
      case `POST ${PATH}/finish`:
        return json({ kind: "connected" });
      case `GET ${PATH}`:
        response.writeHead(303, {
          location:
            url.searchParams.get("session") === session(5)
              ? `${SERVICE}?ordinary=1`
              : "/integrations",
        });
        response.end();
        return;
      default:
        return json({ kind: "cancelled" });
    }
  }
  const form = new URLSearchParams(body);
  switch (`${request.method} ${url.pathname}`) {
    case "GET /realms/workspace/.well-known/openid-configuration":
      return json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`,
        token_endpoint: `${ISSUER}/protocol/openid-connect/token`,
        revocation_endpoint: `${ISSUER}/protocol/openid-connect/revoke`,
        scopes_supported: SCOPE.split(" "),
      });
    case "GET /realms/workspace/protocol/openid-connect/auth": {
      nonce = url.searchParams.get("nonce") ?? "";
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", "code");
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      response.writeHead(302, { location: back.toString() });
      response.end();
      return;
    }
    case "POST /realms/workspace/protocol/openid-connect/token":
      return json({
        ...(form.get("grant_type") === "authorization_code"
          ? { id_token: token({ aud: "lazurio-app", nonce }) }
          : {}),
        access_token: token({ aud: "account" }),
        token_type: "Bearer",
        expires_in: 300,
        refresh_token: token({ typ: "Refresh" }),
        scope: form.get("scope") ?? SCOPE,
      });
    default:
      return json({}, 404);
  }
};

// The next address the app gives the system's browser, from the output's position on.
const systemBrowser = (from: number): Promise<string> =>
  new Promise((resolve) => {
    const check = () => {
      const found = /lazurio-app-e2e system-browser (\S+)\n/u.exec(output.join("").slice(from));
      if (found?.[1] === undefined) return;
      app.process().stdout?.off("data", check);
      resolve(found[1]);
    };
    app.process().stdout?.on("data", check);
    check();
  });
const position = () => output.join("").length;

// The window's page at the address, focused as one the person works in.
const show = async (address: string): Promise<Page> => {
  await app.evaluate(async ({ BaseWindow }, url) => {
    const window = BaseWindow.getAllWindows()[0];
    const view = window?.contentView.children
      .slice(1)
      .find((child): child is Electron.WebContentsView => "webContents" in child);
    if (window === undefined || view === undefined) throw new Error("no remote view");
    // The window's first page, which waits for the hand-over, loads first: it would replace this one.
    if (view.webContents.getURL() === "" || view.webContents.isLoading()) {
      await new Promise<void>((resolve) =>
        view.webContents.once("did-stop-loading", () => resolve()),
      );
    }
    await new Promise<void>((resolve, reject) => {
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- one turn, no clock
      setImmediate(() => void view.webContents.loadURL(url).then(resolve, reject));
    });
    window.focus();
    view.webContents.focus();
  }, address);
  // Playwright learns the address over a connection of its own, which may lag (local-page.ts).
  return Promise.any(
    app
      .windows()
      .map((candidate) =>
        candidate.waitForURL(address, { waitUntil: "commit" }).then(() => candidate),
      ),
  );
};
const signIn = async () => {
  const strip = await localPage(app, "view=tabs");
  const from = position();
  const signedIn = strip.evaluate(() => window.lazurio.signIn());
  const back = await systemBrowser(from);
  // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app and Effect.
  const redirected = await fetch(back.replace(AUTH, browserAuthOrigin), { redirect: "manual" });
  // @effect-diagnostics-next-line globalFetch:off - The same browser, back at the app's loopback.
  await fetch(redirected.headers.get("location") ?? "");
  await signedIn;
};
const connectPage = (origin: string, target: string) =>
  `${origin}/integrations/app/clickup?to=${encodeURIComponent(target)}`;

beforeAll(async () => {
  const names = [HOME, OTHER, AUTH].map((site) => new URL(site).hostname);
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
  userData = temporaryUserData();
  app = await _electron.launch({
    args: [
      `--host-resolver-rules=${[
        ...names.map((name) => `MAP ${name} 127.0.0.1:${address.port}`),
        "MAP * ~NOTFOUND",
      ].join(", ")}`,
      "--ignore-certificate-errors",
      NodePath.resolve(import.meta.dirname, ".."),
    ],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: `${HOME}/integrations`,
      LAZURIO_APP_E2E_AUTH_ISSUER: ISSUER,
    },
  });
  app.process().stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  await localPage(app, "view=tabs");
  // The main process asks Auth with Node's fetch, which the resolver rules do not reach.
  await app.evaluate(({ net }) => {
    globalThis.fetch = (input, init) =>
      net.fetch(input instanceof URL ? input.toString() : input, init);
  });
});

afterAll(async () => {
  await app?.close();
  removeUserData(userData);
  for (const each of [server, browserAuth]) {
    each?.closeAllConnections();
    await new Promise<void>((resolve) => each?.close(() => resolve()));
  }
});

// The app's own lines, which carry no address, state or code of the service.
afterEach((context) => {
  if (context.task.result?.state !== "fail") return;
  process.stderr.write(
    `${got.map(({ route }) => route).join()}\n${output.join("").slice(-3000)}\n`,
  );
});

describe("Lazurio App carrying a sign-in of an Integration", () => {
  it("leaves it to the Environment while the app has no account, and the page stays", async () => {
    const id = session(5);
    const address = connectPage(HOME, `${PATH}?session=${id}`);
    const page = await show(address);
    const from = position();
    await page.locator("button").click({ noWaitAfter: true });
    // The Environment's own redirect to the service, which the guard gives the system's browser.
    assert.strictEqual(await systemBrowser(from), `${SERVICE}?ordinary=1`);
    assert.strictEqual(page.url(), address);
    assert.isFalse(got.some(({ route }) => route === `POST ${PATH}/start`));
    await signIn();
  });

  it("opens it in the system's browser and brings the answer back, and the page stays", async () => {
    const id = session(1);
    const address = connectPage(HOME, `${PATH}?session=${id}`);
    const page = await show(address);
    assert.include(await page.evaluate(() => navigator.userAgent), " LazurioIntegrationReturn/1");
    const from = position();
    await page.locator("button").click({ noWaitAfter: true });
    const opened = new URL(await systemBrowser(from));
    assert.strictEqual(opened.origin + opened.pathname, SERVICE);
    const start = await arrived(`POST ${PATH}/start`, id);
    assert.strictEqual(start.origin, HOME);
    assert.strictEqual(start.site, "same-origin");
    assert.strictEqual(start.cookie, "gateway=window-session");
    assert.strictEqual(start.body["subject"], `${ISSUER}/e2e-person`);

    const returned = new URL(opened.searchParams.get("redirect_uri") ?? "");
    returned.searchParams.set("code", CODE);
    returned.searchParams.set("state", "state-1633");
    // @effect-diagnostics-next-line globalFetch:off - The person's browser returns from the service.
    const answer = await fetch(returned);
    assert.strictEqual(answer.status, 200);
    const shown = await answer.text();
    assert.include(shown, "<main>");
    assert.notInclude(shown, CODE);
    const finish = await arrived(`POST ${PATH}/finish`, id);
    assert.deepStrictEqual(finish.body, {
      session: id,
      answer: { state: "state-1633", code: CODE },
    });
    assert.strictEqual(finish.cookie, "gateway=window-session");

    // The page is the same one, it saw no address of the service, and the log has no code.
    assert.strictEqual(page.url(), address);
    assert.isFalse(
      got.some(({ route, body }) => route === `GET ${PATH}` && body["session"] === id),
    );
    assert.notInclude(output.join(""), CODE);
  });

  it("ends the sign-in at the Environment when the person leaves the page", async () => {
    const id = session(2);
    const page = await show(connectPage(HOME, `${PATH}?session=${id}`));
    const from = position();
    await page.locator("button").click({ noWaitAfter: true });
    const opened = new URL(await systemBrowser(from));
    await show(`${HOME}/integrations`);
    await arrived("POST /api/integrations/cancel", id);
    // Its port is closed: a late return reaches nothing.
    const late = new URL(opened.searchParams.get("redirect_uri") ?? "");
    late.searchParams.set("code", CODE);
    late.searchParams.set("state", "state-1633");
    // @effect-diagnostics-next-line globalFetch:off - The person's browser, too late.
    const reached = await fetch(late).then(
      () => true,
      () => false,
    );
    assert.isFalse(reached);
    assert.isFalse(
      got.some(({ route, body }) => route === `POST ${PATH}/finish` && body["session"] === id),
    );
  });

  it("takes nothing over from a script without a click or from another Environment", async () => {
    const script = session(3);
    const page = await show(connectPage(HOME, `${PATH}?session=${script}`));
    await page.evaluate((to) => location.assign(to), `${PATH}?session=${script}`);
    await arrived(`GET ${PATH}`, script);

    const foreign = session(4);
    const other = await show(connectPage(OTHER, `${HOME}${PATH}?session=${foreign}`));
    await other.locator("button").click({ noWaitAfter: true });
    await arrived(`GET ${PATH}`, foreign);
    assert.isFalse(
      got.some(
        ({ route, body }) =>
          route === `POST ${PATH}/start` &&
          (body["session"] === script || body["session"] === foreign),
      ),
    );
  });
});
