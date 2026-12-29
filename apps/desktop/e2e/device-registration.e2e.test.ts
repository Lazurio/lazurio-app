// End-to-end: the app registers its own device in a network (docs/adr/0011) against a stand-in
// Lazurio Auth and a stand-in control server for each network, with the fake tailnet helper. A new
// node goes by itself; one with a state waits for the person's click; and with the switch off in
// Lazurio Auth only the browser is left. Each in Czech and English. No token, code, cookie or
// address may reach the output, the log or any file of the app, nor stay in a cookie store.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test reads the app's files on disk.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server is the nodes' cue.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTPS server is the page.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { assert, describe, expect, it, vi } from "@effect/vitest";
import { _electron, type ElectronApplication, type Page } from "playwright-core";

import { selfSigned } from "./certificate.ts";
import { columnPage, localPage } from "./local-page.ts";
import { startAuth, startControl, type StandInControl } from "./registration-servers.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const PAGE = "https://launchpad.alice.example-org.lazurio.io/";
const NETWORKS = ["example-org", "second-org"] as const;
const WAIT_MS = Number(process.env["LAZURIO_APP_E2E_WAIT_MS"] ?? "15000");

const shot = async (page: Page, name: string) => {
  const directory = process.env["LAZURIO_APP_E2E_SCREENSHOTS"];
  if (directory !== undefined && directory !== "") {
    await page.screenshot({ path: NodePath.join(directory, name) });
  }
};

interface Trial {
  readonly app: ElectronApplication;
  readonly column: Page;
  readonly auth: Awaited<ReturnType<typeof startAuth>>;
  readonly controls: ReadonlyArray<StandInControl>;
  readonly userData: string;
  readonly output: () => string;
  // Lets the Organization's network answer this device, as after the Admin's approval.
  readonly approve: () => void;
  readonly signIn: () => Promise<void>;
}

const trial = async (
  options: { readonly lang: string; readonly newNodes: boolean; readonly switch: unknown },
  use: (trial: Trial) => Promise<void>,
) => {
  const certificate = selfSigned(["localhost", "launchpad.alice.example-org.lazurio.io"]);
  const auth = await startAuth();
  const controls = await Promise.all(NETWORKS.map(() => startControl(auth, certificate)));
  auth.directory.switch = options.switch;
  auth.directory.networks = NETWORKS.map((tailnet, index) => ({
    tailnet,
    controlUrl: controls[index]?.url ?? "",
  }));
  const pageServer = NodeHttps.createServer(certificate, (_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Launchpad</title><p>launchpad</p>");
  });
  // A node runs once its control server took the confirmation.
  const cue = NodeHttp.createServer((request, response) => {
    const tailnet = new URL(request.url ?? "/", "http://cue").searchParams.get("tailnet");
    const control = controls[NETWORKS.findIndex((name) => name === tailnet)];
    void control?.confirmed.then(() => response.end());
  });
  const portOf = async (server: NodeHttp.Server | NodeHttps.Server) => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no server address");
    return address.port;
  };
  const userData = temporaryUserData();
  const refuse = NodePath.join(userData, "refuse-tunnels");
  NodeFS.writeFileSync(refuse, "");
  const output: Array<string> = [];
  const app = await _electron.launch({
    args: [
      NodePath.resolve(import.meta.dirname, ".."),
      "--show-status",
      "--ignore-certificate-errors",
      `--lang=${options.lang}`,
    ],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: PAGE,
      LAZURIO_APP_E2E_AUTH_ISSUER: auth.issuer,
      LAZURIO_APP_E2E_NODE: process.execPath,
      LAZURIO_APP_E2E_TAILNET_HELPER: NodePath.resolve(
        import.meta.dirname,
        "fake-tailnet-helper.ts",
      ),
      LAZURIO_FAKE_NEW_NODES: String(options.newNodes),
      LAZURIO_FAKE_RUNNING_URL: `http://127.0.0.1:${await portOf(cue)}/running`,
      LAZURIO_FAKE_UPSTREAM: `127.0.0.1:${await portOf(pageServer)}`,
      LAZURIO_FAKE_REFUSE_WHILE: refuse,
      LAZURIO_APP_DEV_TAILNETS: JSON.stringify(
        NETWORKS.map((tailnet, index) => ({
          tailnet,
          controlUrl: controls[index]?.url,
          hostname: "e2e-app",
          domains: [`${tailnet}.lazurio.io`],
        })),
      ),
    },
  });
  for (const stream of [app.process().stdout, app.process().stderr]) {
    stream?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  }
  try {
    const column = await columnPage(app);
    app.context().setDefaultTimeout(WAIT_MS);
    await use({
      app,
      column,
      auth,
      controls,
      userData,
      output: () => output.join(""),
      approve: () => NodeFS.rmSync(refuse),
      signIn: async () => {
        const signedIn = column.evaluate(() => window.lazurio.signIn());
        await expect
          .poll(() => output.join(""), { timeout: WAIT_MS })
          .toContain("system-browser http://127.0.0.1");
        const opened = /system-browser (http:\/\/127\.0\.0\.1\S+)/u.exec(output.join(""))?.[1];
        assert.isDefined(opened);
        // The person's browser: it signs in at Lazurio Auth and returns to the app.
        // @effect-diagnostics-next-line globalFetch:off - A plain request plays the browser.
        await fetch(opened ?? "");
        await signedIn;
      },
    });
    await app.close();
    await noSecretOnDisk(userData, secretsOf({ auth, controls }));
  } catch (error) {
    // The app's own words say more than a wait that ran out.
    process.stderr.write(`${output.join("")}\n${JSON.stringify(auth.requests)}\n`);
    throw error;
  } finally {
    await app.close();
    removeUserData(userData);
    await auth.close();
    for (const control of controls) await control.close();
    for (const server of [pageServer, cue]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
};

const waitingPage = async (app: ElectronApplication, step: string): Promise<Page> => {
  const page = await localPage(app, "#waiting");
  await page.locator(`main.waiting[data-waiting-step="${step}"]`).waitFor({ timeout: WAIT_MS });
  return page;
};

const secretsOf = ({ auth, controls }: Pick<Trial, "auth" | "controls">): ReadonlyArray<string> => [
  ...auth.secrets,
  ...controls.flatMap((control) => control.secrets),
  "hskey-authreq-",
];

// Every file of the app's data, the log included, except the window's own partition: its session of
// Lazurio Auth is its to keep (docs/adr/0002).
const filesOf = (folder: string): ReadonlyArray<string> =>
  NodeFS.readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => NodePath.join(entry.parentPath, entry.name))
    .filter((file) => !file.includes(`${NodePath.sep}Partitions${NodePath.sep}`));

// Only once the app has quit: on Windows Chromium locks files it has open against every read. One of
// its processes may hold a lock a moment longer, so a refused read goes again; a file that stays
// unreadable fails the test, as nobody knows what is in it.
const noSecretOnDisk = async (userData: string, secrets: ReadonlyArray<string>) => {
  const files = filesOf(userData);
  for (const file of [
    NodePath.join("logs", "main.log"),
    NodePath.join("auth", "session.sealed"),
    "Local State",
  ]) {
    assert.isTrue(
      files.some((path) => path.endsWith(`${NodePath.sep}${file}`)),
      `${file} is among the files read`,
    );
  }
  for (const file of files) {
    const text = await vi.waitFor(() => NodeFS.readFileSync(file).toString("latin1"), {
      timeout: WAIT_MS,
    });
    for (const secret of secrets) assert.isFalse(text.includes(secret), `${secret} in ${file}`);
  }
};

const leavesNoTrace = async ({ app, auth, controls, output }: Trial) => {
  const left = await app.evaluate(
    async ({ session }, tailnets) =>
      Promise.all(
        tailnets.map(
          async (tailnet) =>
            (await session.fromPartition(`registration-${tailnet}`).cookies.get({})).length,
        ),
      ),
    [...NETWORKS],
  );
  assert.deepStrictEqual(left, [0, 0], "no cookie stays in a registration's store");
  const secrets = secretsOf({ auth, controls });
  assert.isAbove(secrets.length, 5);
  // What the sign-in's own opening of the browser wrote in a test is no log of the app.
  const log = output()
    .split("\n")
    .filter((line) => !line.startsWith("lazurio-app-e2e system-browser"))
    .join("\n");
  for (const secret of secrets) assert.notInclude(log, secret, "the output");
};

describe.each([
  { lang: "cs", name: "cs" },
  { lang: "en-US", name: "en" },
])("Lazurio App GEN4 registers its own device ($name)", ({ lang, name }) => {
  it("joins every network of a new node without a click", async () => {
    await trial({ lang, newNodes: true, switch: true }, async (run) => {
      const { app, column, controls, auth, output } = run;
      // Nobody is signed in yet: the app waits for the account with the permission it has.
      await waitingPage(app, "connect");
      for (const control of controls) assert.deepStrictEqual(control.requests, []);
      await run.signIn();
      const page = await waitingPage(app, "approval");
      for (const tailnet of NETWORKS) {
        await column
          .locator(`[data-tailnet="${tailnet}"][data-state="running"][data-approval="waiting"]`)
          .waitFor({ timeout: WAIT_MS });
      }
      // One confirmation each, and the list read for each of them.
      for (const control of controls) {
        assert.lengthOf(
          control.requests.filter((request) => request.startsWith("POST ")),
          1,
        );
      }
      assert.isAtLeast(
        auth.requests.filter((request) => request.includes("network-directory")).length,
        2,
      );
      // What the Admin sees too, before the approval.
      const device = page.locator('[data-device="example-org"]');
      assert.strictEqual(await device.locator("[data-device-code]").innerText(), "59BH-A1AX");
      assert.strictEqual(await device.locator("[data-device-name]").innerText(), "e2e-app");
      assert.strictEqual(await device.locator("[data-device-address]").innerText(), "100.64.0.99");
      assert.strictEqual(
        await device.locator("[data-device-account]").innerText(),
        "Alice Example",
      );
      // Not called connected before the network answers.
      assert.notMatch(
        await column.locator('[data-tailnet="example-org"] .shell__state').innerText(),
        /Připojeno|Connected/u,
      );
      await shot(page, `cekani-na-schvaleni-${name}.png`);
      await shot(column, `stav-ceka-na-schvaleni-${name}.png`);
      await leavesNoTrace(run);
      assert.notInclude(output(), "system-browser https://");

      run.approve();
      await column
        .locator('[data-tailnet="example-org"][data-approval="open"]')
        .waitFor({ timeout: WAIT_MS });
      // And after it.
      assert.strictEqual(
        await column.locator('[data-device="example-org"] [data-device-code]').innerText(),
        "59BH-A1AX",
      );
      await column.locator('[data-tailnet="second-org"][data-approval="waiting"]').waitFor();
      await shot(column, `stav-pripojeno-${name}.png`);
    });
  });

  it("waits for one click where a node had a state", async () => {
    await trial({ lang, newNodes: false, switch: true }, async (run) => {
      const { app, column, controls, output } = run;
      await run.signIn();
      const page = await waitingPage(app, "connect");
      const strip = await localPage(app, "view=tabs");
      await strip.locator('[data-strip-label="connect"]').waitFor();
      assert.include(
        await page.locator("[data-connect-networks]").innerText(),
        lang === "cs"
          ? "Toto zařízení není připojené k těmto sítím."
          : "This device is not connected to these networks.",
      );
      for (const tailnet of NETWORKS) {
        await page.locator(`li[data-connect-network="${tailnet}"]`).waitFor();
      }
      await shot(page, `pripojit-${name}.png`);
      await shot(column, `stav-nepripojeno-${name}.png`);
      await strip.locator('[data-action="status-bubble"]').click();
      await strip.locator('[data-bubble-item="connect"]').waitFor();
      await shot(strip, `bublina-pripojit-${name}.png`);
      // Neither a confirmation nor any other request before the click, nor a browser.
      for (const control of controls) assert.deepStrictEqual(control.requests, []);
      assert.notInclude(output(), "system-browser https://");
      await strip.locator('[data-bubble-item="connect"] [data-action="networks-connect"]').click();
      for (const tailnet of NETWORKS) {
        await column
          .locator(`[data-tailnet="${tailnet}"][data-state="running"][data-approval="unknown"]`)
          .waitFor({ timeout: WAIT_MS });
      }
      const running = await waitingPage(app, "unreachable");
      await running.locator("[data-device-code]").waitFor();
      await shot(running, `prostredi-neodpovida-${name}.png`);
      await leavesNoTrace(run);
    });
  });

  it("leaves only the browser while Lazurio Auth has the switch off", async () => {
    await trial({ lang, newNodes: true, switch: undefined }, async (run) => {
      const { app, column, controls, output } = run;
      await run.signIn();
      const page = await waitingPage(app, "connect");
      await page
        .locator('[data-connect-problem="switched-off"]')
        .first()
        .waitFor({ timeout: WAIT_MS });
      await column
        .locator('[data-tailnet="second-org"][data-step="browser"]')
        .waitFor({ timeout: WAIT_MS });
      await shot(page, `jen-v-prohlizeci-${name}.png`);
      for (const control of controls) assert.deepStrictEqual(control.requests, []);
      assert.notInclude(output(), "system-browser https://", "nothing opens by itself");
      await page
        .locator('[data-action="tailnet-open-sign-in"][data-connect-network="example-org"]')
        .click();
      await expect
        .poll(output, { timeout: WAIT_MS })
        .toContain(`system-browser ${controls[0]?.url}/register/hskey-authreq-`);
      assert.notInclude(output(), `system-browser ${controls[1]?.url}`);
    });
  });
});
