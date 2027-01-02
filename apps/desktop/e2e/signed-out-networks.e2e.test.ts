// End-to-end: the networks belong to an account (SignedOutNetworks). A session that ended by itself
// and a start while signed out keep the network list and every network's key and state, and open no
// network's sign-in; the same account's sign-in starts them again. The person's sign-out, also one a
// quit cut off, and another account's sign-in remove them, and the app starts again when its
// networks ran. A fake Lazurio Auth on the loopback signs the person in, as
// network-sign-in.e2e.test.ts does.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test writes and reads the app's data on disk.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server plays Lazurio Auth.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app and its data on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { textOf } from "../src/main/NetworkDirectory.ts";
import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

// Nothing serves it: the page of a network the app does not have.
const ENVIRONMENT = "https://launchpad.e2e.lazurio.io/";

let auth: NodeHttp.Server;
let issuer: string;
let userData: string;
let app: ElectronApplication;
// The app's process, kept at launch: once the app has quit, Playwright on Windows no longer
// answers `app.process()`.
let child: ReturnType<ElectronApplication["process"]>;
const output: Array<string> = [];
let signIns = 0;
// The account that signs in, whether Lazurio Auth refuses every refresh, as once the session is
// over, and the networks its directory names; none while it is out of reach.
let person = "e2e-person";
let refuseRefresh = false;
let networks: ReadonlyArray<unknown> | undefined;
// Each revoked refresh token, and the gate of the revocation's answer.
const revocations: Array<string> = [];
let revocationAsked = Promise.withResolvers<void>();
let revocationAnswer = Promise.withResolvers<void>();

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const nonces = new Map<string, string>();
const idToken = (nonce: string) =>
  [
    segment({ alg: "none", typ: "JWT" }),
    segment({
      iss: issuer,
      aud: "lazurio-app",
      azp: "lazurio-app",
      sub: person,
      nonce,
      iat: 1_600_000_000,
      exp: 4_102_444_800,
    }),
    "",
  ].join(".");
const accessToken = (scope: string) =>
  [
    segment({ alg: "none", typ: "JWT" }),
    segment({
      iss: issuer,
      aud: scope.includes(" ") ? "account" : scope,
      azp: "lazurio-app",
      sub: person,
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
  response.writeHead(status, { "content-type": "application/json" });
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
      if (refuseRefresh && form.get("grant_type") === "refresh_token") {
        return json(response, 400, {
          error: "invalid_grant",
          error_description: "Session not active",
        });
      }
      const nonce = nonces.get(form.get("code") ?? "");
      const scope = form.get("scope") ?? "openid lazurio-device-entry lazurio-network-directory";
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
    // The revocation waits until the test lets it answer.
    case "POST /protocol/openid-connect/revoke":
      revocations.push(new URLSearchParams(body).get("token") ?? "");
      revocationAsked.resolve();
      await revocationAnswer.promise;
      restartsAtAnswer.push(restarts());
      response.writeHead(200);
      response.end();
      return;
    // Out of reach, the app stays signed in and keeps no new list.
    case "GET /lazurio-network-directory/networks":
      return networks === undefined
        ? json(response, 503, { error: "network_directory_unavailable" })
        : json(response, 200, { schema: "lazurio.network-directory.v1", networks });
    default:
      response.writeHead(404);
      response.end();
  }
};

const directoryFile = () => NodePath.join(userData, "network-directory.json");
const stateRoot = () => NodePath.join(userData, "tailnets");
// The account's network, as Lazurio Auth names it.
const NETWORK = {
  tailnet: "example",
  controlUrl: "https://headscale.example.lazurio.io",
  organizations: [{ id: "4b6a8c1e-0000-4000-8000-000000000001" }],
  domains: ["example.lazurio.io"],
};
// What a signed-in run leaves: the account's list and a network's node state with its key.
const leaveNetworks = () => {
  NodeFS.writeFileSync(directoryFile(), textOf([NETWORK]));
  NodeFS.mkdirSync(NodePath.join(stateRoot(), "example"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(stateRoot(), "example", "tailscaled.state"), "state");
  NodeFS.writeFileSync(NodePath.join(stateRoot(), "example.key"), "sealed");
};
// The same nodes: the list, the key and the state exactly as leaveNetworks wrote them.
const assertNetworksKept = () => {
  assert.strictEqual(NodeFS.readFileSync(directoryFile(), "utf8"), textOf([NETWORK]));
  const read = (...names: ReadonlyArray<string>) =>
    NodeFS.readFileSync(NodePath.join(stateRoot(), ...names), "utf8");
  assert.strictEqual(read("example", "tailscaled.state"), "state");
  assert.strictEqual(read("example.key"), "sealed");
};
const networksLeft = () => NodeFS.existsSync(directoryFile()) || NodeFS.existsSync(stateRoot());

// The revocation's result in the log, either way: on a slow runner Lazurio Auth's held answer may
// come after the app's own limit of 5 s, and the app then goes on without it.
const revocationResult = (log: string) =>
  Math.max(
    log.indexOf("the sign-out revoked at Lazurio Auth"),
    log.indexOf("the sign-out was not revoked at Lazurio Auth"),
  );

// The restarts the app's hook wrote to a file (main.ts), which a quit cannot cut off as it may the
// output; and how many there were when Lazurio Auth answered each revocation.
const restartsFile = () => NodePath.join(userData, "e2e-restarts");
const restarts = () =>
  NodeFS.existsSync(restartsFile())
    ? NodeFS.readFileSync(restartsFile(), "utf8")
        .split("\n")
        .filter((line) => line.startsWith("restart")).length
    : 0;
const restartsAtAnswer: Array<number> = [];

// The nodes the fake tailnet helper started: a line each, with the digest of the node's state key.
const startedFile = () => NodePath.join(userData, "e2e-nodes-started");
const nodesStarted = () =>
  NodeFS.existsSync(startedFile())
    ? NodeFS.readFileSync(startedFile(), "utf8").split("\n").filter(Boolean)
    : [];
const withNode = () => ({
  LAZURIO_APP_E2E_NODE: process.execPath,
  LAZURIO_APP_E2E_TAILNET_HELPER: NodePath.resolve(import.meta.dirname, "fake-tailnet-helper.ts"),
  LAZURIO_FAKE_STARTED_FILE: startedFile(),
  LAZURIO_APP_DEV_TAILNETS: JSON.stringify([
    {
      tailnet: NETWORK.tailnet,
      controlUrl: NETWORK.controlUrl,
      hostname: "e2e-app",
      domains: NETWORK.domains,
    },
  ]),
});

// Starts the app; its window may never open when the app restarts at once (`exited`).
const start = async (more: Record<string, string> = {}) => {
  output.length = 0;
  NodeFS.rmSync(restartsFile(), { force: true });
  app = await _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, "..")],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: ENVIRONMENT,
      LAZURIO_APP_E2E_NETWORK_MISSING: "true",
      LAZURIO_APP_E2E_AUTH_ISSUER: issuer,
      // Auth's held answer may outlast the app's own 5 s on a slow runner; the test waits for it.
      LAZURIO_APP_E2E_REVOCATION_WITHIN_MS: "60000",
      ...more,
    },
  });
  child = app.process();
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
};
const launch = async (more?: Record<string, string>) => {
  await start(more);
  await localPage(app, "view=tabs");
};
const exited = () =>
  new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("exit", () => resolve());
  });

// Resolves once the app's output has the line, after the mark.
const printed = (line: string, from = 0): Promise<void> =>
  new Promise((resolve) => {
    const check = () => {
      if (!output.join("").slice(from).includes(line)) return;
      child.stdout?.off("data", check);
      resolve();
    };
    child.stdout?.on("data", check);
    check();
  });

// Resolves once the fake helper has started this many nodes in all.
const untilStarted = (count: number) =>
  new Promise<void>((resolve) => {
    const check = () => {
      if (nodesStarted().length < count) return;
      NodeFS.unwatchFile(startedFile(), check);
      resolve();
    };
    NodeFS.watchFile(startedFile(), { interval: 50 }, check);
    check();
  });

const signInOnly = async () => {
  const strip = await localPage(app, "view=tabs");
  const from = output.join("").length;
  // The app may start again right after the sign-in, before the page hears of its end.
  void strip.evaluate(() => window.lazurio.signIn()).catch(() => undefined);
  await printed("lazurio-app-e2e system-browser ", from);
  const address = /lazurio-app-e2e system-browser (\S+)/u.exec(output.join("").slice(from))?.[1];
  if (address === undefined) throw new Error("no sign-in address");
  // The person's browser signs in and comes back to the app's loopback.
  // @effect-diagnostics-next-line globalFetch:off - The person's browser, outside the app and Effect.
  await fetch(address);
};
const signInThroughBrowser = async () => {
  await signInOnly();
  const strip = await localPage(app, "view=tabs");
  await strip.locator('[data-strip-label="network"][data-network-step="not-read"]').waitFor();
};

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
  userData = temporaryUserData();
  leaveNetworks();
  await launch();
});

afterAll(async () => {
  if (child?.exitCode === null && child.signalCode === null) await app.close();
  removeUserData(userData);
  auth?.closeAllConnections();
  await new Promise<void>((resolve) => auth?.close(() => resolve()));
});

describe("Lazurio App GEN4's networks without a signed-in account", () => {
  it("keeps the networks at a start while signed out, and opens no network's sign-in", async () => {
    const strip = await localPage(app, "view=tabs");
    await strip.locator('[data-strip-label="network"][data-network-step="sign-in"]').waitFor();
    assertNetworksKept();
    assert.notInclude(output.join(""), "lazurio-app-e2e system-browser");
    assert.strictEqual(signIns, 0);
  });

  it("removes them at a sign-out, without a restart while no network runs", async () => {
    // No account was noted on this computer yet, so nobody can say whose the networks are.
    await signInThroughBrowser();
    assert.isFalse(networksLeft());
    leaveNetworks();
    const strip = await localPage(app, "view=tabs");
    const from = output.join("").length;
    revocationAnswer.resolve();
    await strip.evaluate(() => window.lazurio.signOut());
    await strip.locator('[data-strip-label="network"][data-network-step="sign-in"]').waitFor();
    // The label follows the account's change at once; the removal comes right after it.
    await printed("networks' list and states are gone", from);
    assert.isFalse(networksLeft());
    assert.notInclude(output.join("").slice(from), "lazurio-app-e2e restart app");
  });

  it("starts again only after the sign-out's revocation, when the networks ran", async () => {
    await signInThroughBrowser();
    await app.close();
    // The next start is signed in, so its networks would run.
    leaveNetworks();
    await launch();
    assert.isTrue(
      networksLeft(),
      `expected networks to remain after signed-in launch:\n${output.join("")}`,
    );
    revocationAsked = Promise.withResolvers<void>();
    revocationAnswer = Promise.withResolvers<void>();
    const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const strip = await localPage(app, "view=tabs");
    void strip.evaluate(() => window.lazurio.signOut()).catch(() => undefined);
    // While Lazurio Auth has not answered the revocation, the app does not quit.
    await revocationAsked.promise;
    // The account's change has been handled (the networks are gone), and still no restart: before,
    // that change itself quit the app.
    await printed("networks' list and states are gone");
    assert.isFalse(networksLeft());
    assert.notInclude(output.join(""), "lazurio-app-e2e restart app");
    revocationAnswer.resolve();
    await ended;
    assert.isFalse(networksLeft());
    // No restart before Lazurio Auth answered this revocation, and one after it.
    assert.strictEqual(restartsAtAnswer.at(-1), 0);
    assert.strictEqual(restarts(), 1);
    // The log says the same when the quit left it whole.
    const log = output.join("");
    if (revocationResult(log) > -1 && log.includes("lazurio-app-e2e restart app")) {
      assert.isBelow(revocationResult(log), log.indexOf("lazurio-app-e2e restart app"));
    }
    assert.lengthOf(
      revocations.filter((token) => token.startsWith("refresh-")),
      2,
    );
  });

  it("finishes at the next start a sign-out that a quit cut off", async () => {
    await launch();
    await signInThroughBrowser();
    await app.close();
    leaveNetworks();
    await launch();
    revocationAsked = Promise.withResolvers<void>();
    revocationAnswer = Promise.withResolvers<void>();
    const strip = await localPage(app, "view=tabs");
    void strip.evaluate(() => window.lazurio.signOut()).catch(() => undefined);
    await revocationAsked.promise;
    await printed("networks' list and states are gone");
    // What a node still running writes after the removal.
    leaveNetworks();
    const ended = exited();
    await app.evaluate(({ app: electron }) => electron.quit()).catch(() => undefined);
    revocationAnswer.resolve();
    await ended;
    await launch();
    const later = await localPage(app, "view=tabs");
    await later.locator('[data-strip-label="network"][data-network-step="sign-in"]').waitFor();
    assert.isFalse(networksLeft());
  });

  it("keeps the networks when the session ends by itself, and starts them for the same account", async () => {
    await signInThroughBrowser();
    await app.close();
    leaveNetworks();
    // The session is over at Lazurio Auth: the first refresh of the start is refused.
    refuseRefresh = true;
    await start();
    await exited();
    // The app starts again so that the nodes stop.
    assert.strictEqual(restarts(), 1);
    assertNetworksKept();
    refuseRefresh = false;
    await launch();
    const strip = await localPage(app, "view=tabs");
    await strip.locator('[data-strip-label="network"][data-network-step="sign-in"]').waitFor();
    assert.notInclude(output.join(""), "lazurio-app-e2e system-browser");
    assertNetworksKept();
    // The same account and the same list: the app starts again with its networks.
    networks = [NETWORK];
    const ended = exited();
    await signInOnly();
    await ended;
    assert.strictEqual(restarts(), 1);
    assertNetworksKept();
  });

  it("removes them when another account signs in after that", async () => {
    networks = undefined;
    refuseRefresh = true;
    await start();
    await exited();
    assertNetworksKept();
    refuseRefresh = false;
    await launch();
    person = "e2e-other-person";
    await signInOnly();
    // The label tells of the other account, so the log says when the sign-in's own read ended.
    await printed("network directory not read");
    assert.isFalse(networksLeft());
  });

  it("removes them and starts again when another account signs in over a running session", async () => {
    await app.close();
    leaveNetworks();
    await launch();
    assertNetworksKept();
    person = "e2e-person";
    const ended = exited();
    await signInOnly();
    await ended;
    assert.isFalse(networksLeft());
    assert.strictEqual(restarts(), 1);
  });

  it("ends at the next start a sign-out cut off before the session ended", async () => {
    networks = undefined;
    await launch();
    await signInThroughBrowser();
    await app.close();
    leaveNetworks();
    // The mark signOutApp writes first, here empty, as a quit during its write leaves it.
    NodeFS.writeFileSync(NodePath.join(userData, "networks-to-remove"), "");
    const revoked = revocations.length;
    revocationAnswer.resolve();
    await launch(withNode());
    const strip = await localPage(app, "view=tabs");
    await strip.locator('[data-strip-label="network"][data-network-step="sign-in"]').waitFor();
    assert.lengthOf(revocations, revoked + 1);
    assert.isFalse(networksLeft());
    assert.isFalse(NodeFS.existsSync(NodePath.join(userData, "auth", "session.sealed")));
    assert.deepStrictEqual(nodesStarted(), []);
    await app.close();
  });

  it("ends such a sign-out whose session does not open, and not before that session is gone", async () => {
    const mark = NodePath.join(userData, "networks-to-remove");
    const session = NodePath.join(userData, "auth", "session.sealed");
    leaveNetworks();
    NodeFS.writeFileSync(mark, "sign-out");
    // A session that can be neither opened nor removed: a later start would open it again.
    NodeFS.mkdirSync(NodePath.join(session, "stays"), { recursive: true });
    await launch(withNode());
    await app.close();
    assert.isFalse(networksLeft());
    assert.strictEqual(NodeFS.readFileSync(mark, "utf8"), "sign-out");
    // One that only does not open, as while the keystore is locked.
    NodeFS.rmSync(session, { recursive: true });
    NodeFS.writeFileSync(session, "sealed");
    await launch(withNode());
    await app.close();
    assert.isFalse(NodeFS.existsSync(session));
    assert.isFalse(NodeFS.existsSync(mark));
    assert.deepStrictEqual(nodesStarted(), []);
  });

  it("starts the same node, with the same key, once the same account signs in again", async () => {
    await launch();
    await signInThroughBrowser();
    await app.close();
    // A signed-in start makes the node's key.
    await launch(withNode());
    await untilStarted(1);
    await app.close();
    const [first] = nodesStarted();
    // The session is over at Lazurio Auth: the app starts again, and then starts no node.
    refuseRefresh = true;
    await start(withNode());
    await exited();
    refuseRefresh = false;
    const before = nodesStarted().length;
    await launch(withNode());
    const strip = await localPage(app, "view=tabs");
    await strip.locator('[data-strip-label="network"][data-network-step="sign-in"]').waitFor();
    assert.lengthOf(nodesStarted(), before);
    // The account's list restarts the app after the sign-in, and the next start runs the node.
    networks = [NETWORK];
    const ended = exited();
    await signInOnly();
    await ended;
    networks = undefined;
    assert.lengthOf(nodesStarted(), before);
    await launch(withNode());
    await untilStarted(before + 1);
    assert.deepStrictEqual([...new Set(nodesStarted())], [first]);
  });

  it("ends a sign-out whose session could be neither removed nor emptied at the next start", async () => {
    // Signed in, with its node running (the test before).
    const mark = NodePath.join(userData, "networks-to-remove");
    const session = NodePath.join(userData, "auth", "session.sealed");
    const sealed = NodeFS.readFileSync(session);
    NodeFS.rmSync(session);
    NodeFS.mkdirSync(NodePath.join(session, "stays"), { recursive: true });
    const strip = await localPage(app, "view=tabs");
    const ended = exited();
    void strip.evaluate(() => window.lazurio.signOut()).catch(() => undefined);
    await ended;
    assert.strictEqual(NodeFS.readFileSync(mark, "utf8"), "sign-out");
    // The disk works again, and the session is there as before: the next start ends it.
    NodeFS.rmSync(session, { recursive: true });
    NodeFS.writeFileSync(session, sealed);
    const before = nodesStarted().length;
    await launch(withNode());
    const later = await localPage(app, "view=tabs");
    await later.locator('[data-strip-label="network"][data-network-step="sign-in"]').waitFor();
    assert.lengthOf(nodesStarted(), before);
    assert.isFalse(NodeFS.existsSync(session));
    assert.isFalse(NodeFS.existsSync(mark));
    assert.isFalse(networksLeft());
  });

  it("refuses another account while running nodes' networks cannot be marked", async () => {
    const mark = NodePath.join(userData, "networks-to-remove");
    await signInThroughBrowser();
    await app.close();
    const before = nodesStarted().length;
    await launch(withNode());
    await untilStarted(before + 1);
    NodeFS.mkdirSync(NodePath.join(mark, "stays"), { recursive: true });
    person = "e2e-other-person";
    await signInOnly();
    await printed("the networks of the account before could not be removed");
    // What the running node still writes after the removal.
    leaveNetworks();
    await app.close();
    NodeFS.rmSync(mark, { recursive: true });
    // Signed out, and no account matches them: the other account's sign-in removes them.
    await launch(withNode());
    assertNetworksKept();
    assert.lengthOf(nodesStarted(), before + 1);
    await signInOnly();
    await printed("network directory not read");
    assert.isFalse(networksLeft());
    assert.lengthOf(nodesStarted(), before + 1);
  });
});
