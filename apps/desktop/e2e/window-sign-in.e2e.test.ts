// End-to-end: the app hands its sign-in to the window (WindowSignIn.ts) against a stand-in Lazurio
// Auth whose cookies are those of Keycloak 26.7.3 for the hand-over (KEYCLOAK_IDENTITY without
// Max-Age, KEYCLOAK_SESSION with it). The window's partition keeps them, a page of the window sends
// them to Auth, a restart loses the one without Max-Age and the next start's hand-over brings it
// back, and a sign-out takes Auth's cookies out of the window. Before that, the same against an Auth
// that does not know the hand-over yet: it refuses a sign-in that asks for its scope, as Keycloak
// does, and the app signs in and out as before. Every launch has the same data folder.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The mark of a failed sign-out, on disk.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server plays Lazurio Auth.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const HANDOVER_SCOPE = "lazurio-session-handover";

let auth: NodeHttp.Server;
let page: NodeHttp.Server;
let issuer: string;
let pageUrl: string;
let userData: string;
let app: ElectronApplication;
const output: Array<string> = [];
let signIns = 0;
// Whether Auth knows the hand-over: its scope in the discovery, and a sign-in that asks for it.
let handoverOffered = false;
// The scope of each sign-in of the app.
const signInScopes: Array<string> = [];
// Each hand-over: what the request carried.
const handovers: Array<{
  readonly origin: string | undefined;
  readonly scope: unknown;
  readonly aud: unknown;
  readonly length: number;
  readonly contentLength: string;
  readonly transferEncoding: string | undefined;
  readonly search: string;
}> = [];
// Each visit of the Overview's sign-in at Auth: whether it carried the session's cookie.
const overviewVisits: Array<boolean> = [];
// Each refresh token the app revoked.
const revoked: Array<string> = [];
// How Auth answers the next hand-overs: 204 with the session's cookies, or 401.
let handoverAnswer: 204 | 401 | 404 = 204;

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const claimsOf = (token: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as Record<
    string,
    unknown
  >;
const nonces = new Map<string, string>();
// The scope each code and refresh token was granted.
const granted = new Map<string, string>();
const idToken = (nonce: string) =>
  [
    segment({ alg: "none", typ: "JWT" }),
    segment({
      iss: issuer,
      aud: "lazurio-app",
      azp: "lazurio-app",
      sub: "e2e-person",
      nonce,
      iat: 1_600_000_000,
      exp: 4_102_444_800,
    }),
    "",
  ].join(".");
// A refresh with exactly one of the app's scopes gets that scope and its one audience.
const accessToken = (scope: string) =>
  [
    segment({ alg: "none", typ: "JWT" }),
    segment({
      iss: issuer,
      aud: scope.includes(" ") ? "account" : scope,
      azp: "lazurio-app",
      sub: "e2e-person",
      scope,
      iat: 1_600_000_000,
      exp: 4_102_444_800,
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

const json = (response: NodeHttp.ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
};

const serveAuth = async (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
  const url = new URL(request.url ?? "/", issuer);
  const path = url.pathname.replace(new URL(issuer).pathname, "");
  const body = await readBody(request);
  switch (`${request.method} ${path}`) {
    case "GET /.well-known/openid-configuration":
      return json(response, 200, {
        issuer,
        authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
        token_endpoint: `${issuer}/protocol/openid-connect/token`,
        revocation_endpoint: `${issuer}/protocol/openid-connect/revoke`,
        scopes_supported: [
          "openid",
          "lazurio-device-entry",
          "lazurio-network-directory",
          ...(handoverOffered ? [HANDOVER_SCOPE] : []),
        ],
      });
    // A page's sign-in (prompt=none, or the Overview's client): Keycloak signs in only with its
    // login cookie, and shows its sign-in page to a window without it.
    case "GET /protocol/openid-connect/auth": {
      if (url.searchParams.get("client_id") === "overview") {
        const back = new URL(url.searchParams.get("redirect_uri") ?? "");
        overviewVisits.push((request.headers.cookie ?? "").includes("KEYCLOAK_IDENTITY="));
        if (!(request.headers.cookie ?? "").includes("KEYCLOAK_IDENTITY=")) {
          response.writeHead(200, { "content-type": "text/html" });
          response.end("<!doctype html><title>Sign in</title><p>sign-in page</p>");
          return;
        }
        back.searchParams.set("code", "overview");
        response.writeHead(302, { location: back.toString() });
        response.end();
        return;
      }
      if (url.searchParams.get("prompt") === "none") {
        const back = new URL(url.searchParams.get("redirect_uri") ?? "");
        const signedIn = (request.headers.cookie ?? "").includes("KEYCLOAK_IDENTITY=");
        back.searchParams.set(signedIn ? "code" : "error", signedIn ? "silent" : "login_required");
        response.writeHead(302, { location: back.toString() });
        response.end();
        return;
      }
      const scope = url.searchParams.get("scope") ?? "";
      signInScopes.push(scope);
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      if (scope.split(" ").includes(HANDOVER_SCOPE) && !handoverOffered) {
        back.searchParams.set("error", "invalid_scope");
      } else {
        signIns += 1;
        const code = `code-${signIns}`;
        nonces.set(code, url.searchParams.get("nonce") ?? "");
        granted.set(code, scope);
        granted.set(`refresh-${signIns}`, scope);
        back.searchParams.set("code", code);
      }
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      back.searchParams.set("iss", issuer);
      response.writeHead(302, { location: back.toString() });
      response.end();
      return;
    }
    case "POST /protocol/openid-connect/token": {
      const form = new URLSearchParams(body);
      const nonce = nonces.get(form.get("code") ?? "");
      const scope = form.get("scope") ?? granted.get(form.get("code") ?? "") ?? "";
      // A refresh only narrows what the sign-in was granted.
      if (
        form.get("grant_type") === "refresh_token" &&
        !(granted.get(form.get("refresh_token") ?? "") ?? "").split(" ").includes(scope)
      ) {
        return json(response, 400, { error: "invalid_scope" });
      }
      return json(response, 200, {
        ...(form.get("grant_type") === "authorization_code" && nonce !== undefined
          ? { id_token: idToken(nonce) }
          : {}),
        access_token: accessToken(scope),
        token_type: "Bearer",
        expires_in: 300,
        refresh_token: `refresh-${signIns}`,
        scope,
      });
    }
    case "POST /protocol/openid-connect/revoke":
      revoked.push(new URLSearchParams(body).get("token") ?? "");
      response.writeHead(200);
      response.end();
      return;
    // The hand-over (Auth's draft contract, 5. 12.): a bearer of exactly the scope, no body, no
    // query, no Origin; 204 with Keycloak's login cookies for the same session.
    case "POST /lazurio-session-handover/session": {
      const claims = claimsOf((request.headers.authorization ?? "").replace(/^Bearer /u, ""));
      handovers.push({
        origin: request.headers.origin,
        scope: claims["scope"],
        aud: claims["aud"],
        length: body.length,
        contentLength: request.headers["content-length"] ?? "0",
        transferEncoding: request.headers["transfer-encoding"],
        search: url.search,
      });
      if (handoverAnswer === 401) return json(response, 401, { error: "unauthorized" });
      // The issuer's edge before it routes the hand-over: its own page, no cookie.
      if (handoverAnswer === 404) {
        response.writeHead(404, { "content-type": "text/html" });
        response.end("<!doctype html><title>Not found</title>");
        return;
      }
      const realm = new URL(issuer).pathname;
      response.writeHead(204, {
        "cache-control": "no-store",
        "set-cookie": [
          `KEYCLOAK_IDENTITY=identity-${handovers.length}; Path=${realm}/; SameSite=None; Secure; HttpOnly`,
          `KEYCLOAK_SESSION=session-1; Path=${realm}/; SameSite=None; Secure; Max-Age=2592000`,
        ],
      });
      response.end();
      return;
    }
    // A page of Auth in the window: which of its cookies it got.
    case "GET /echo":
      response.writeHead(200, { "content-type": "text/plain" });
      response.end(request.headers.cookie ?? "no cookie");
      return;
    default:
      response.writeHead(404);
      response.end();
  }
};

const launch = async () => {
  output.length = 0;
  app = await _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, "..")],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: pageUrl,
      LAZURIO_APP_E2E_AUTH_ISSUER: issuer,
    },
  });
  app.process().stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  await localPage(app, "view=tabs");
};

// Resolves once the app's output has the line.
const printed = (line: string): Promise<void> =>
  new Promise((resolve) => {
    const check = () => {
      if (!output.join("").includes(line)) return;
      app.process().stdout?.off("data", check);
      resolve();
    };
    app.process().stdout?.on("data", check);
    check();
  });

// The names of Auth's cookies in the window's partition.
const authCookies = () =>
  app.evaluate(async ({ session }, origin) => {
    const cookies = await session.fromPartition("persist:lazurio-remote").cookies.get({});
    return cookies
      .filter((cookie) => origin.includes(cookie.domain ?? ""))
      .map((cookie) => cookie.name)
      .toSorted();
  }, issuer);

// What a page of Auth in the window got: the window's page goes to Auth's echo, as a link would.
const echoInWindow = () =>
  app.evaluate(async ({ BaseWindow }, address) => {
    const view = BaseWindow.getAllWindows()
      .flatMap((window) => window.contentView.children.slice(1))
      .find((child): child is Electron.WebContentsView => "webContents" in child);
    if (view === undefined) throw new Error("no remote view");
    // The window's first page loads first: a second load would cut it.
    if (view.webContents.isLoading()) {
      await new Promise<void>((resolve) =>
        view.webContents.once("did-stop-loading", () => resolve()),
      );
    }
    await view.webContents.loadURL(address);
    return view.webContents.executeJavaScript("document.body.innerText") as Promise<string>;
  }, `${issuer}/echo`);

// Where a silent sign-in (prompt=none) with the window's cookies came back: a code or an error.
// The guard keeps the window's pages on Lazurio, which the stand-in on the loopback is not, so the
// request goes from the window's partition itself, with its cookies.
const silentSignIn = () =>
  app.evaluate(
    async ({ net, session }, { address, back }) => {
      const silent = new URL(address);
      silent.searchParams.set("prompt", "none");
      silent.searchParams.set("client_id", "a-page-of-lazurio");
      silent.searchParams.set("redirect_uri", back);
      const landed = await new Promise<URL>((resolve, reject) => {
        const request = net.request({
          url: silent.toString(),
          session: session.fromPartition("persist:lazurio-remote"),
          useSessionCookies: true,
          redirect: "manual",
        });
        request.on("redirect", (_status, _method, location) => {
          request.abort();
          resolve(new URL(location));
        });
        request.on("response", () => reject(new Error("no redirect")));
        request.on("error", reject);
        request.end();
      });
      return landed.searchParams.get("error") ?? landed.searchParams.get("code") ?? "nothing";
    },
    { address: `${issuer}/protocol/openid-connect/auth`, back: pageUrl },
  );

beforeAll(async () => {
  auth = NodeHttp.createServer((request, response) => {
    serveAuth(request, response).catch(() => {
      response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((resolve) => auth.listen(0, "127.0.0.1", resolve));
  const address = auth.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  issuer = `http://127.0.0.1:${address.port}/realms/workspace`;
  page = NodeHttp.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Overview</title><p>overview</p>");
  });
  await new Promise<void>((resolve) => page.listen(0, "127.0.0.1", resolve));
  const pageAddress = page.address();
  if (pageAddress === null || typeof pageAddress === "string") throw new Error("no port");
  pageUrl = `http://localhost:${pageAddress.port}/`;
  userData = temporaryUserData();
  await launch();
});

afterAll(async () => {
  await app?.close();
  removeUserData(userData);
  for (const server of [auth, page]) {
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  }
});

// The person signs the app in: their browser follows Auth back to the app's loopback.
const signIn = async () => {
  const strip = await localPage(app, "view=tabs");
  const signedIn = strip.evaluate(() => window.lazurio.signIn());
  await printed("lazurio-app-e2e system-browser ");
  const address = /lazurio-app-e2e system-browser (\S+)/u.exec(output.join(""))?.[1];
  if (address === undefined) return assert.fail("no sign-in address");
  // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app and Effect.
  await fetch(address);
  await signedIn;
};

describe("Lazurio App GEN4 handing its sign-in to the window", () => {
  it("signs in and out as before while Auth does not know the hand-over", async () => {
    // The window's own sign-in, made in it as today.
    await app.evaluate(
      ({ session }, url) =>
        session.fromPartition("persist:lazurio-remote").cookies.set({
          url,
          name: "KEYCLOAK_IDENTITY",
          value: "own",
          path: "/realms/workspace/",
          expirationDate: 4_102_444_800,
        }),
      `${issuer}/`,
    );
    await signIn();
    assert.deepStrictEqual(signInScopes, ["openid lazurio-device-entry lazurio-network-directory"]);
    const strip = await localPage(app, "view=tabs");
    await strip.evaluate(() => window.lazurio.signOut());
    assert.deepStrictEqual(revoked, ["refresh-1"]);
    await app.close();
    // The next start runs before the window loads: the window's own sign-in is still there.
    await launch();
    assert.deepStrictEqual(await authCookies(), ["KEYCLOAK_IDENTITY"]);
    assert.strictEqual(await silentSignIn(), "silent");
    assert.deepStrictEqual(handovers, []);
    await app.evaluate(({ session }) =>
      session.fromPartition("persist:lazurio-remote").clearStorageData({ storages: ["cookies"] }),
    );
    await app.close();
    revoked.length = 0;
    handoverOffered = true;
    await launch();
  });

  it("signs the window in with one POST after the app's sign-in", async () => {
    await signIn();
    await printed("auth: the window's sign-in handed over");
    assert.deepStrictEqual(handovers, [
      {
        origin: undefined,
        scope: HANDOVER_SCOPE,
        aud: HANDOVER_SCOPE,
        length: 0,
        contentLength: "0",
        transferEncoding: undefined,
        search: "",
      },
    ]);
    assert.deepStrictEqual(await authCookies(), ["KEYCLOAK_IDENTITY", "KEYCLOAK_SESSION"]);
    assert.include(await echoInWindow(), "KEYCLOAK_IDENTITY=identity-1");
    assert.strictEqual(await silentSignIn(), "silent");
  });

  it("loses the session cookie at a restart, and the next start's hand-over brings it back", async () => {
    await app.close();
    // A restart whose hand-over Auth refuses: what the partition kept on its own.
    handoverAnswer = 401;
    await launch();
    await printed("auth: the window's sign-in was not handed over");
    assert.deepStrictEqual(await authCookies(), ["KEYCLOAK_SESSION"]);
    // The strip's label offers the account's sign-in again; nothing opens by itself.
    const strip = await localPage(app, "view=tabs");
    await strip
      .locator('[data-strip-label="network"][data-network-step="window-sign-in"]')
      .waitFor();
    assert.notInclude(output.join(""), "lazurio-app-e2e system-browser ");
    await app.close();
    // Before the issuer routes the hand-over (404): only a log, and no label.
    handoverAnswer = 404;
    await launch();
    await printed("auth: the window's sign-in was not handed over");
    assert.deepStrictEqual(await authCookies(), ["KEYCLOAK_SESSION"]);
    const quiet = await localPage(app, "view=tabs");
    assert.strictEqual(
      await quiet
        .locator('[data-strip-label="network"][data-network-step="window-sign-in"]')
        .count(),
      0,
    );
    await app.close();
    handoverAnswer = 204;
    await launch();
    await printed("auth: the window's sign-in handed over");
    assert.deepStrictEqual(await authCookies(), ["KEYCLOAK_IDENTITY", "KEYCLOAK_SESSION"]);
    assert.include(await echoInWindow(), `KEYCLOAK_IDENTITY=identity-${handovers.length}`);
    assert.isTrue(handovers.every((each) => each.origin === undefined));
  });

  it("hands the sign-in over once when a page of the window meets Auth's sign-in without it", async () => {
    // The window lost the session's cookie, as after the person cleared it.
    await app.evaluate(
      ({ session }, url) =>
        session.fromPartition("persist:lazurio-remote").cookies.remove(url, "KEYCLOAK_IDENTITY"),
      `${issuer}/`,
    );
    // The window's page visits Auth's sign-in; the guard then refuses the redirect to the stand-in,
    // which is no page of Lazurio, so the test reads what reached Auth.
    const visit = () =>
      app
        .evaluate(
          async ({ BaseWindow }, address) => {
            const view = BaseWindow.getAllWindows()
              .flatMap((window) => window.contentView.children.slice(1))
              .find((child): child is Electron.WebContentsView => "webContents" in child);
            if (view === undefined) throw new Error("no remote view");
            await view.webContents.loadURL(address);
          },
          `${issuer}/protocol/openid-connect/auth?client_id=overview&redirect_uri=${encodeURIComponent(`${issuer}/echo`)}`,
        )
        .catch(() => undefined);
    const before = handovers.length;
    // The visit waited for one hand-over and reached Auth with the session's cookie.
    await visit();
    assert.deepStrictEqual(overviewVisits, [true]);
    assert.strictEqual(handovers.length, before + 1);
    // With the cookie, a visit hands nothing over.
    await visit();
    assert.deepStrictEqual(overviewVisits, [true, true]);
    assert.strictEqual(handovers.length, before + 1);
  });

  it("takes Auth's cookies out of the window at a sign-out, and a restart brings none back", async () => {
    const strip = await localPage(app, "view=tabs");
    await strip.evaluate(() => window.lazurio.signOut());
    await printed("auth: the window's sign-in taken out");
    // The coordinator's choice of 5. 12.: the app and the window sign out, the browser does not.
    assert.deepStrictEqual(revoked, [`refresh-${signIns}`]);
    assert.deepStrictEqual(await authCookies(), []);
    assert.strictEqual(await silentSignIn(), "login_required");
    // The next start, without a new sign-in, hands nothing over: it runs before the window opens.
    const before = handovers.length;
    await app.close();
    await launch();
    assert.strictEqual(handovers.length, before);
    assert.deepStrictEqual(await authCookies(), []);
    assert.include(await echoInWindow(), "no cookie");
    assert.strictEqual(await silentSignIn(), "login_required");
  });

  it("clears the window's storage at the next start when a sign-out could not", async () => {
    // A sign-out whose clearing failed left Auth's cookie and its mark (WindowSignIn.takeOut).
    await app.evaluate(
      ({ session }, url) =>
        session.fromPartition("persist:lazurio-remote").cookies.set({
          url,
          name: "KEYCLOAK_SESSION",
          value: "stale",
          expirationDate: 4_102_444_800,
        }),
      `${issuer}/`,
    );
    assert.deepStrictEqual(await authCookies(), ["KEYCLOAK_SESSION"]);
    await app.close();
    const mark = NodePath.join(userData, "window-sign-in");
    assert.isFalse(NodeFS.existsSync(mark));
    NodeFS.writeFileSync(mark, "sign-out-pending");
    await launch();
    await printed("auth: the window's sign-in taken out");
    assert.deepStrictEqual(await authCookies(), []);
    assert.isFalse(NodeFS.existsSync(mark));
    assert.strictEqual(await silentSignIn(), "login_required");
  });
});
