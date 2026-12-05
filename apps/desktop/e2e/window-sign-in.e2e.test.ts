// End-to-end: the app hands its sign-in to the window (WindowSignIn.ts) against a stand-in Lazurio
// Auth whose cookies are those of Keycloak 26.7.3 for the hand-over (KEYCLOAK_IDENTITY without
// Max-Age, KEYCLOAK_SESSION with it). The window's partition keeps them, a page of the window sends
// them to Auth, a restart loses the one without Max-Age and the next start's hand-over brings it
// back, and a sign-out takes Auth's cookies out of the window. Two launches, the same data folder.
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server plays Lazurio Auth.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, expect, it } from "@effect/vitest";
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
// Each hand-over: what the request carried.
const handovers: Array<{
  readonly origin: string | undefined;
  readonly scope: unknown;
  readonly aud: unknown;
  readonly length: number;
  readonly search: string;
}> = [];
// How Auth answers the next hand-overs: 204 with the session's cookies, or 401.
let handoverAnswer: 204 | 401 = 204;

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const claimsOf = (token: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as Record<
    string,
    unknown
  >;
const nonces = new Map<string, string>();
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
      });
    case "GET /protocol/openid-connect/auth": {
      signIns += 1;
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      const code = `code-${signIns}`;
      nonces.set(code, url.searchParams.get("nonce") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      back.searchParams.set("iss", issuer);
      response.writeHead(302, { location: back.toString() });
      response.end();
      return;
    }
    case "POST /protocol/openid-connect/token": {
      const form = new URLSearchParams(body);
      const nonce = nonces.get(form.get("code") ?? "");
      const scope =
        form.get("scope") ??
        `openid lazurio-device-entry lazurio-network-directory ${HANDOVER_SCOPE}`;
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
        search: url.search,
      });
      if (handoverAnswer === 401) return json(response, 401, { error: "unauthorized" });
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

describe("Lazurio App GEN4 handing its sign-in to the window", () => {
  it("signs the window in with one POST after the app's sign-in", async () => {
    const strip = await localPage(app, "view=tabs");
    const from = output.join("").length;
    void strip.evaluate(() => window.lazurio.signIn());
    await printed("lazurio-app-e2e system-browser ");
    const address = /lazurio-app-e2e system-browser (\S+)/u.exec(output.join("").slice(from))?.[1];
    if (address === undefined) return assert.fail("no sign-in address");
    // The person's browser signs in and comes back to the app's loopback.
    // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app and Effect.
    await fetch(address);
    await printed("auth: the window's sign-in handed over");
    assert.deepStrictEqual(handovers, [
      { origin: undefined, scope: HANDOVER_SCOPE, aud: HANDOVER_SCOPE, length: 0, search: "" },
    ]);
    assert.deepStrictEqual(await authCookies(), ["KEYCLOAK_IDENTITY", "KEYCLOAK_SESSION"]);
    assert.include(await echoInWindow(), "KEYCLOAK_IDENTITY=identity-1");
  });

  it("loses the session cookie at a restart, and the next start's hand-over brings it back", async () => {
    await app.close();
    // A restart whose hand-over Auth refuses: what the partition kept on its own.
    handoverAnswer = 401;
    await launch();
    await printed("auth: the window's sign-in was not handed over");
    assert.deepStrictEqual(await authCookies(), ["KEYCLOAK_SESSION"]);
    await app.close();
    handoverAnswer = 204;
    await launch();
    await printed("auth: the window's sign-in handed over");
    assert.deepStrictEqual(await authCookies(), ["KEYCLOAK_IDENTITY", "KEYCLOAK_SESSION"]);
    assert.include(await echoInWindow(), `KEYCLOAK_IDENTITY=identity-${handovers.length}`);
    assert.isTrue(handovers.every((each) => each.origin === undefined));
  });

  it("takes Auth's cookies out of the window at a sign-out", async () => {
    const strip = await localPage(app, "view=tabs");
    await strip.evaluate(() => window.lazurio.signOut());
    await printed("auth: the window's sign-in taken out");
    await expect.poll(authCookies).toEqual([]);
  });
});
