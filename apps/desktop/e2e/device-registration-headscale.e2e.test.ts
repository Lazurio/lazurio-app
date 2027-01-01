// The app's own registration of its device (docs/adr/0011) with the real tailnet helper against a
// real Headscale, on this computer only: the stand-in Lazurio Auth signs the control server's
// question in. LAZURIO_APP_E2E_HEADSCALE names Headscale's binary; without it nothing runs here.
// A new node goes by itself; one that expired or was removed, with the app open or closed, waits
// for the person's click; and the shown code is the one of the key Headscale has.
// @effect-diagnostics-next-line nodeBuiltinImport:off - Headscale runs beside the test.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The stand-in Lazurio Auth signs its tokens.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Headscale's configuration on disk.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain request plays the browser.
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, expect, it, vi } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { _electron, type ElectronApplication, type Page } from "playwright-core";

import { deviceCodeOf } from "../src/main/DeviceCode.ts";
import { selfSigned } from "./certificate.ts";
import { columnPage, localPage } from "./local-page.ts";
import { startAuth, type StandInAuth } from "./registration-servers.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const headscale = process.env["LAZURIO_APP_E2E_HEADSCALE"] ?? "";
const WAIT_MS = 30_000;
const TAILNET = "example-org";

const NodesOfHeadscale = Schema.Array(
  Schema.Struct({
    id: Schema.Union([Schema.Number, Schema.String]),
    node_key: Schema.String,
    given_name: Schema.String,
    ip_addresses: Schema.Array(Schema.String),
    user: Schema.Struct({ name: Schema.String }),
  }),
);
const decodeNodes = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.NullOr(NodesOfHeadscale)),
);

const freePort = async (): Promise<number> => {
  const server = NodeNet.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
};

// What a control server asks of Lazurio Auth besides the sign-in: its keys, a token for a code and
// the person behind it.
const answerControlServer = (auth: StandInAuth) => {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const person = {
    sub: "e2e-person",
    preferred_username: "alice",
    name: "Alice Example",
    email: "alice@example.test",
    email_verified: true,
  };
  auth.other = (request, response, body) => {
    const path = new URL(request.url ?? "/", auth.issuer).pathname;
    const json = (value: unknown) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
      return true;
    };
    if (path.endsWith("/certs")) {
      const key = publicKey.export({ format: "jwk" });
      return json({ keys: [{ ...key, kid: "e2e", alg: "RS256", use: "sig" }] });
    }
    if (path.endsWith("/userinfo")) return json(person);
    const code = auth.codes.get(new URLSearchParams(body).get("code") ?? "");
    if (!path.endsWith("/token") || code === undefined) return false;
    const signed = `${base64({ alg: "RS256", kid: "e2e" })}.${base64({
      iss: auth.issuer,
      aud: code.clientId,
      iat: 0,
      // A fixed end far away: the test reads no clock.
      exp: 4_102_444_800,
      nonce: code.nonce,
      ...person,
    })}`;
    const signature = NodeCrypto.sign("RSA-SHA256", Buffer.from(signed), privateKey);
    return json({
      access_token: "control-server-token",
      token_type: "Bearer",
      expires_in: 300,
      id_token: `${signed}.${signature.toString("base64url")}`,
    });
  };
};

describe.skipIf(headscale === "")("Lazurio App GEN4 registers its device at Headscale", () => {
  let folder: string;
  let userData: string;
  let auth: StandInAuth;
  let control: NodeChildProcess.ChildProcess;
  let controlUrl: string;
  let app: ElectronApplication | undefined;
  let output: Array<string> = [];

  const cli = (...args: ReadonlyArray<string>): string =>
    NodeChildProcess.execFileSync(
      headscale,
      ["-c", NodePath.join(folder, "config.yaml"), "-o", "json", ...args],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
  const nodes = () => decodeNodes(cli("nodes", "list")) ?? [];

  const launch = async (): Promise<Page> => {
    output = [];
    const launched = await _electron.launch({
      args: [
        NodePath.resolve(import.meta.dirname, ".."),
        "--show-status",
        "--ignore-certificate-errors",
        "--lang=en-US",
      ],
      env: {
        ...process.env,
        SSL_CERT_FILE: NodePath.join(folder, "cert.pem"),
        LAZURIO_APP_E2E: "true",
        LAZURIO_APP_E2E_USER_DATA: userData,
        LAZURIO_APP_E2E_REMOTE_URL: `https://launchpad.${TAILNET}.lazurio.io/`,
        LAZURIO_APP_E2E_AUTH_ISSUER: auth.issuer,
        LAZURIO_APP_DEV_TAILNETS: JSON.stringify([
          {
            tailnet: TAILNET,
            controlUrl,
            hostname: "alice-app",
            domains: [`${TAILNET}.lazurio.io`],
          },
        ]),
      },
    });
    app = launched;
    for (const stream of [launched.process().stdout, launched.process().stderr]) {
      stream?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
    }
    launched.context().setDefaultTimeout(WAIT_MS);
    return columnPage(launched);
  };
  const quit = async () => {
    await app?.close();
    app = undefined;
  };
  const row = (column: Page, more: string) =>
    column.locator(`[data-tailnet="${TAILNET}"]${more}`).waitFor({ timeout: WAIT_MS });
  const confirmations = () => output.join("").split("registration: the walk ended").length - 1;

  // The shown device is the one Headscale has, by its name, its current key and its address.
  const showsWhatHeadscaleHas = async (column: Page) => {
    const [node, ...others] = nodes();
    assert.isDefined(node);
    assert.lengthOf(others, 0);
    const shown = column.locator(`[data-device="${TAILNET}"]`);
    assert.strictEqual(
      await shown.locator("[data-device-code]").innerText(),
      Option.getOrUndefined(deviceCodeOf(node?.node_key ?? "")),
    );
    assert.strictEqual(await shown.locator("[data-device-name]").innerText(), node?.given_name);
    // A node that started from its kept map has its new address with the first map after it is let in.
    await expect
      .poll(() => shown.locator("[data-device-address]").innerText(), { timeout: WAIT_MS })
      .toBe(node?.ip_addresses.find((address) => address.includes(".")));
    return node;
  };

  // The network waits for the click, nothing goes by itself, and the click connects it.
  const waitsForTheClick = async (column: Page) => {
    await row(column, '[data-state="needs-login"][data-step="click"]');
    const before = confirmations();
    await column.locator('[data-action="networks-connect"]').click();
    await row(column, '[data-state="running"][data-approval="unknown"]');
    // Headscale lets the node in before it has answered the confirmation.
    await expect.poll(confirmations, { timeout: WAIT_MS }).toBe(before + 1);
    assert.notInclude(output.join(""), "system-browser https://");
    return showsWhatHeadscaleHas(column);
  };

  beforeAll(async () => {
    folder = temporaryUserData();
    userData = temporaryUserData();
    auth = await startAuth();
    answerControlServer(auth);
    const [port, metrics, grpc] = [await freePort(), await freePort(), await freePort()];
    controlUrl = `https://localhost:${port}`;
    auth.directory.networks = [{ tailnet: TAILNET, controlUrl }];
    auth.directory.switch = true;
    const { cert, key } = selfSigned(["localhost"]);
    const file = (name: string) => JSON.stringify(NodePath.join(folder, name));
    NodeFS.writeFileSync(NodePath.join(folder, "cert.pem"), cert);
    NodeFS.writeFileSync(NodePath.join(folder, "key.pem"), key);
    NodeFS.writeFileSync(
      NodePath.join(folder, "derp.yaml"),
      "regions:\n  900:\n    regionid: 900\n    regioncode: e2e\n    regionname: e2e\n    nodes:\n      - {name: 900a, regionid: 900, hostname: 127.0.0.1, ipv4: 127.0.0.1, derpport: 1, stunport: -1}\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(folder, "config.yaml"),
      `server_url: ${controlUrl}
listen_addr: 127.0.0.1:${port}
metrics_listen_addr: 127.0.0.1:${metrics}
grpc_listen_addr: 127.0.0.1:${grpc}
tls_cert_path: ${file("cert.pem")}
tls_key_path: ${file("key.pem")}
noise: {private_key_path: ${file("noise.key")}}
prefixes: {v4: 100.64.0.0/10, v6: "fd7a:115c:a1e0::/48", allocation: sequential}
derp: {server: {enabled: false}, urls: [], paths: [${file("derp.yaml")}], auto_update_enabled: false}
disable_check_updates: true
node: {expiry: 0}
database: {type: sqlite, sqlite: {path: ${file("db.sqlite")}}}
log: {level: warn}
policy: {mode: file, path: ""}
dns: {magic_dns: false, base_domain: e2e.example, override_local_dns: false, nameservers: {global: []}}
unix_socket: ${file("hs.sock")}
oidc: {issuer: "${auth.issuer}", client_id: headscale-e2e, client_secret: e2e, scope: [openid], pkce: {enabled: true, method: S256}}
`,
    );
    control = NodeChildProcess.spawn(
      headscale,
      ["-c", NodePath.join(folder, "config.yaml"), "serve"],
      { stdio: ["ignore", "ignore", NodeFS.openSync(NodePath.join(folder, "headscale.log"), "w")] },
    );
    // Its socket answers once it serves.
    await vi.waitFor(() => assert.lengthOf(nodes(), 0), { timeout: WAIT_MS });
  });

  afterAll(async () => {
    await quit();
    const ended = new Promise<void>((resolve) => control.once("exit", () => resolve()));
    control.kill();
    await ended;
    await auth.close();
    removeUserData(userData);
    removeUserData(folder);
  });

  it("joins as a new node without a click, for the account of the app", async () => {
    const column = await launch();
    const signedIn = column.evaluate(() => window.lazurio.signIn());
    await expect
      .poll(() => output.join(""), { timeout: WAIT_MS })
      .toContain("system-browser http://127.0.0.1");
    // @effect-diagnostics-next-line globalFetch:off - A plain request plays the browser.
    await fetch(/system-browser (http:\S+)/u.exec(output.join(""))?.[1] ?? "");
    await signedIn;
    await row(column, '[data-state="running"][data-approval="unknown"]');
    const node = await showsWhatHeadscaleHas(column);
    assert.strictEqual(node?.user.name, "alice");
    assert.notInclude(output.join(""), "system-browser https://");
    assert.notInclude(output.join(""), "hskey-");
    await localPage(app as ElectronApplication, "#waiting");
  });

  // The app asks the node for another address on this answer alone.
  it("answers 410 to a registration it no longer knows", async () => {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      NodeHttps.get(
        `${controlUrl}/register/hskey-authreq-${"a".repeat(24)}`,
        { rejectUnauthorized: false },
        (answer) => {
          answer.resume();
          resolve(answer.statusCode);
        },
      ).on("error", reject);
    });
    assert.strictEqual(status, 410);
  });

  it("runs again after a restart without any registration", async () => {
    await quit();
    const column = await launch();
    await row(column, '[data-state="running"][data-approval="unknown"]');
    assert.strictEqual(confirmations(), 0);
  });

  it("waits for a click once an Admin expired it, with the app open", async () => {
    const column = await columnPage(app as ElectronApplication);
    const [before] = nodes();
    cli("nodes", "expire", "-i", String(before?.id));
    const after = await waitsForTheClick(column);
    assert.strictEqual(after?.id, before?.id);
    assert.notStrictEqual(after?.node_key, before?.node_key);
  });

  it("waits for a click once an Admin expired it, with the app closed", async () => {
    await quit();
    cli("nodes", "expire", "-i", String(nodes()[0]?.id));
    await waitsForTheClick(await launch());
  });

  it("waits for a click once an Admin removed it, with the app closed", async () => {
    await quit();
    cli("nodes", "delete", "--force", "-i", String(nodes()[0]?.id));
    await waitsForTheClick(await launch());
  });

  it("waits for a click once an Admin removed it, with the app open", async () => {
    const column = await columnPage(app as ElectronApplication);
    cli("nodes", "delete", "--force", "-i", String(nodes()[0]?.id));
    await waitsForTheClick(column);
  });
});
