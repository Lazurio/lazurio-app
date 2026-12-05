// A measurement, not a check: what a web page of Lazurio gets in the app's window, feature by
// feature, against what a browser gives it (Matěj, 5. 12.: modules are ordinary web apps). Each probe
// runs in the real app with a page on a Lazurio name and records what happened; nothing fails on a
// result. It runs only with LAZURIO_APP_E2E_PARITY_REPORT, the file the table goes to.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The table goes to a file.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTPS server is the page.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterAll, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication, type Page } from "playwright-core";

import { selfSigned } from "./certificate.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const REPORT = process.env["LAZURIO_APP_E2E_PARITY_REPORT"];
const HOST = "launchpad.parity.lazurio.io";
// The system the table was measured on: the CI runner's, or the one the person names.
const SYSTEM =
  process.env["RUNNER_OS"] ?? process.env["LAZURIO_APP_E2E_PARITY_SYSTEM"] ?? "unnamed";

const PAGE = `<!doctype html><meta charset="utf-8"><title>Parity</title>
<body style="font:16px system-ui;padding:24px">
<p id="text">Lazurio parity page</p>
<a id="download" href="/file.txt" download>download</a>
<input id="file" type="file">
<button id="go" style="width:200px;height:60px">go</button>
</body>`;

let server: NodeHttps.Server;
let userData: string;
let downloads: string;
let app: ElectronApplication;
const output: Array<string> = [];
const rows: Array<{ readonly feature: string; readonly result: string }> = [];

const record = (feature: string, result: string) => {
  rows.push({ feature, result });
};

// The remote page as Playwright knows it.
const remotePage = async (): Promise<Page> => {
  for (;;) {
    const page = app.windows().find((window) => window.url().includes(HOST));
    if (page !== undefined) return page;
    await app.waitForEvent("window");
  }
};

// A script in the page with a person's gesture, as a click would give it; its result, its error, or
// that it did not settle within `waitMs`, timed in the page itself.
const inPage = (code: string, waitMs = 5_000): Promise<string> =>
  app
    .evaluate(
      async ({ webContents }, { host, script }) => {
        const page = webContents.getAllWebContents().find((each) => each.getURL().includes(host));
        if (page === undefined) return "no page";
        return page.executeJavaScript(script, true).then(
          (value: unknown) => String(value),
          (error: unknown) => `error ${String(error)}`,
        );
      },
      {
        host: HOST,
        script: `Promise.race([Promise.resolve().then(() => ${code}), new Promise((resolve) => setTimeout(() => resolve("no answer within ${waitMs} ms"), ${waitMs}))])`,
      },
    )
    .catch((error: unknown) => `probe failed: ${String(error)}`);

const settle = (expression: string) =>
  `Promise.resolve().then(() => ${expression}).then((value) => "resolved " + (Array.isArray(value) ? "array of " + value.length : typeof value === "object" && value !== null ? (value.constructor?.name ?? "object") : String(value)), (error) => "rejected " + (error?.name ?? "") + ": " + (error?.message ?? String(error)))`;

beforeAll(async () => {
  if (REPORT === undefined) return;
  const { cert, key } = selfSigned([HOST]);
  server = NodeHttps.createServer({ cert, key }, (request, response) => {
    if (request.url === "/file.txt") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("parity");
      return;
    }
    if (request.url === "/popup") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        `<!doctype html><script>window.opener ? window.opener.postMessage("from-popup", "*") : document.title = "no opener"</script><p>popup</p>`,
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  userData = temporaryUserData();
  downloads = NodePath.join(userData, "downloads");
  NodeFS.mkdirSync(downloads, { recursive: true });
  app = await _electron.launch({
    args: [
      NodePath.resolve(import.meta.dirname, ".."),
      "--ignore-certificate-errors",
      `--host-resolver-rules=MAP ${HOST} 127.0.0.1:${address.port}`,
      // Chromium's fake camera and microphone: a request reaches the app's permission handler on a
      // runner without devices, so the table shows the app's answer, not the runner's hardware.
      "--use-fake-device-for-media-stream",
    ],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: `https://${HOST}/`,
      LAZURIO_APP_E2E_DOWNLOADS: downloads,
    },
  });
  app.process().stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  const page = await remotePage();
  await page.locator("#text").waitFor();
});

afterAll(async () => {
  if (REPORT === undefined) return;
  const table = [
    `| Feature | ${SYSTEM} |`,
    "| --- | --- |",
    ...rows.map(
      (row) => `| ${row.feature} | ${row.result.replace(/\|/gu, "/").replace(/\n/gu, " ")} |`,
    ),
  ].join("\n");
  NodeFS.writeFileSync(REPORT, `${table}\n`);
  NodeFS.writeFileSync(`${REPORT}.json`, JSON.stringify({ platform: SYSTEM, rows }, null, 2));
  // On macOS the print dialog of the last measurement holds the main process too, so neither a quit
  // nor app.exit answers: the measured app ends by a kill, and its folder goes when it can.
  const exited = new Promise((resolve) => app?.process().once("exit", resolve));
  app?.process().kill("SIGKILL");
  await exited;
  try {
    removeUserData(userData);
  } catch {
    // A child process of the killed app may still hold a file on Windows: a runner's temp folder.
  }
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

describe.skipIf(REPORT === undefined)("Lazurio App against a browser, measured", () => {
  it("right-click menu", async () => {
    // The app's menu is a native one (ContextMenu.ts): its items are read instead of shown, on a
    // plain place, in a text field with a selection and on a link.
    for (const [place, setup] of [
      [
        "on the page",
        `(() => { const box = document.querySelector("#text").getBoundingClientRect(); return [Math.round(box.x + 5), Math.round(box.y + box.height / 2)]; })()`,
      ],
      [
        "in a text field with a selection",
        `(() => { const field = document.createElement("input"); field.value = "gh auth login"; document.body.append(field); field.focus(); field.select(); const box = field.getBoundingClientRect(); return [Math.round(box.x + 10), Math.round(box.y + box.height / 2)]; })()`,
      ],
      [
        "on a link",
        `(() => { const box = document.querySelector("#download").getBoundingClientRect(); return [Math.round(box.x + 5), Math.round(box.y + box.height / 2)]; })()`,
      ],
    ] as const) {
      const items = await app.evaluate(
        async ({ Menu, webContents }, { host, code }) => {
          const contents = webContents
            .getAllWebContents()
            .find((each) => each.getURL().includes(host));
          if (contents === undefined) return "no page";
          const popup = Menu.prototype.popup;
          let shown: ReadonlyArray<string> | undefined;
          Menu.prototype.popup = function (this: Electron.Menu) {
            shown = this.items.map((item) => (item.type === "separator" ? "-" : item.label));
          };
          contents.focus();
          const [x, y] = (await contents.executeJavaScript(code, true)) as [number, number];
          contents.sendInputEvent({ type: "mouseDown", x, y, button: "right", clickCount: 1 });
          contents.sendInputEvent({ type: "mouseUp", x, y, button: "right", clickCount: 1 });
          // The menu comes with the page's context-menu event, after a round trip to the page.
          await contents.executeJavaScript(
            "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
          );
          await contents.executeJavaScript(
            "new Promise((resolve) => requestAnimationFrame(resolve))",
          );
          Menu.prototype.popup = popup;
          return shown === undefined ? "no menu" : `menu: ${shown.join(" ")}`;
        },
        { host: HOST, code: setup },
      );
      record(`Right-click ${place}`, items);
    }
  });

  it("download", async () => {
    const page = await remotePage();
    await page.locator("#download").click();
    await page.waitForTimeout(1500);
    const saved = NodeFS.readdirSync(downloads);
    const said = output.join("").includes("download") ? " (logged)" : "";
    record(
      "Download (a link with download)",
      saved.length > 0
        ? `saved: ${saved.join(", ")}${said}; outside tests Electron asks where with its Save dialog`
        : `nothing saved${said}`,
    );
  });

  it("file input", async () => {
    const page = await remotePage();
    const chooser = page.waitForEvent("filechooser", { timeout: 4000 }).then(
      () => "file chooser opens",
      () => "no file chooser",
    );
    await page.locator("#file").click();
    record("<input type=file>", await chooser);
  });

  it("drag and drop of a file", () => {
    record(
      "Drag and drop of a file from the system",
      "not measurable on a CI runner (needs the system's drag); measured on the trial Mac",
    );
  });

  it("pop-ups and an OAuth window", async () => {
    const before = await app.evaluate(({ webContents }) => webContents.getAllWebContents().length);
    const result = await inPage(
      `new Promise((resolve) => { let opened = "null"; addEventListener("message", (event) => resolve("returns " + opened + "; opener's postMessage: " + String(event.data))); const w = window.open("/popup", "oauth", "width=500,height=600"); opened = w === null ? "null" : "a window object"; setTimeout(() => resolve("returns " + opened + "; opener's postMessage: none"), 3000); })`,
      6000,
    );
    const after = await app.evaluate(({ webContents }) => webContents.getAllWebContents().length);
    const tabs = await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length);
    record(
      "window.open (OAuth pop-up)",
      `${result}; web contents ${before} → ${after}; windows ${tabs}`,
    );
  });

  it("third-party sign-in pages", async () => {
    for (const [name, url] of [
      ["Google", "https://accounts.google.com/"],
      ["Microsoft", "https://login.microsoftonline.com/"],
      ["Apple", "https://appleid.apple.com/"],
      ["GitHub", "https://github.com/login"],
    ] as const) {
      const from = output.join("").length;
      await inPage(`location.assign(${JSON.stringify(url)}), "navigating"`, 2000);
      const page = await remotePage().catch(() => undefined);
      await page?.waitForTimeout(2500);
      const handed = output.join("").slice(from).includes(`system-browser ${url}`);
      const where = await app.evaluate(({ webContents }, host) => {
        const all = webContents.getAllWebContents().map((each) => each.getURL());
        return all
          .filter((address) => !address.startsWith("lazurio-app:") && !address.includes(host))
          .join(" ");
      }, HOST);
      record(
        `Sign-in page: ${name}`,
        handed
          ? "handed to the system's browser"
          : `stays in the window (${where || "no other page"})`,
      );
      // Back to the parity page for the next probes.
      await app.evaluate(async ({ webContents }, host) => {
        const page = webContents.getAllWebContents().find((each) => {
          const address = each.getURL();
          return !address.startsWith("lazurio-app:") && !address.startsWith("devtools:");
        });
        await page?.loadURL(`https://${host}/`).catch(() => undefined);
      }, HOST);
      await (await remotePage()).locator("#text").waitFor();
    }
  });

  it("permissions and device APIs", async () => {
    const probes: ReadonlyArray<readonly [string, string]> = [
      [
        "Microphone (getUserMedia audio)",
        settle(`navigator.mediaDevices.getUserMedia({ audio: true })`),
      ],
      [
        "Camera (getUserMedia video)",
        settle(`navigator.mediaDevices.getUserMedia({ video: true })`),
      ],
      [
        "Screen share (getDisplayMedia)",
        settle(`navigator.mediaDevices.getDisplayMedia({ video: true })`),
      ],
      ["Notifications (requestPermission)", settle(`Notification.requestPermission()`)],
      [
        "Clipboard write from a script, without a click",
        settle(`navigator.clipboard.writeText("parity")`),
      ],
      ["Clipboard read", settle(`navigator.clipboard.readText()`)],
      [
        "Geolocation",
        `new Promise((resolve) => navigator.geolocation.getCurrentPosition(() => resolve("position"), (error) => resolve("error " + error.code + ": " + error.message), { timeout: 4000 }))`,
      ],
      [
        "Passkey: platform authenticator available",
        settle(`PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()`),
      ],
      [
        "Passkey: create (WebAuthn)",
        settle(
          `navigator.credentials.create({ publicKey: { challenge: new Uint8Array(32), rp: { name: "Lazurio", id: location.hostname }, user: { id: new Uint8Array(16), name: "parity", displayName: "Parity" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }], timeout: 4000 } })`,
        ),
      ],
      [
        "Web Bluetooth",
        `navigator.bluetooth ? ${settle(`navigator.bluetooth.requestDevice({ acceptAllDevices: true })`)} : "navigator.bluetooth missing"`,
      ],
      [
        "WebUSB",
        `navigator.usb ? ${settle(`navigator.usb.requestDevice({ filters: [] })`)} : "navigator.usb missing"`,
      ],
      [
        "WebHID",
        `navigator.hid ? ${settle(`navigator.hid.requestDevice({ filters: [] })`)} : "navigator.hid missing"`,
      ],
      [
        "Web Serial",
        `navigator.serial ? ${settle(`navigator.serial.requestPort()`)} : "navigator.serial missing"`,
      ],
      ["Web MIDI", settle(`navigator.requestMIDIAccess()`)],
      [
        "Fullscreen (requestFullscreen)",
        settle(
          `document.documentElement.requestFullscreen().then(() => document.exitFullscreen())`,
        ),
      ],
      [
        "Web Share (navigator.share)",
        `navigator.share ? ${settle(`navigator.share({ text: "parity" })`)} : "navigator.share missing"`,
      ],
      ["Persistent storage", settle(`navigator.storage.persist()`)],
      [
        "Permissions API: microphone",
        settle(`navigator.permissions.query({ name: "microphone" }).then((s) => s.state)`),
      ],
    ];
    for (const [feature, code] of probes) record(feature, await inPage(code, 6000));
    // A person's click, as the app counts it (Hardening.ts input-event), then a copy button's write.
    record(
      "Clipboard write after a click",
      await app.evaluate(async ({ webContents }, host) => {
        const page = webContents.getAllWebContents().find((each) => each.getURL().includes(host));
        if (page === undefined) return "no page";
        page.focus();
        const [x, y] = (await page.executeJavaScript(
          `(() => {
            const button = document.createElement("button");
            button.textContent = "Copy";
            button.style.cssText = "position:fixed;right:20px;bottom:20px;width:120px;height:40px";
            button.addEventListener("click", () => {
              window.parityCopied = navigator.clipboard.writeText("parity").then(
                () => "written", (error) => "rejected " + error.name + ": " + error.message);
            });
            document.body.append(button);
            const box = button.getBoundingClientRect();
            return [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)];
          })()`,
        )) as [number, number];
        page.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
        page.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
        return page.executeJavaScript(
          `new Promise((resolve) => {
            const wait = () => (window.parityCopied ? window.parityCopied.then(resolve) : requestAnimationFrame(wait));
            wait();
          })`,
        ) as Promise<string>;
      }, HOST),
    );
  });

  // Last: a print dialog may hold the page, so the probe does not wait for its answer.
  it("print", async () => {
    let settled = "no answer: window.print() holds the page";
    void inPage(
      `new Promise((resolve) => { addEventListener("beforeprint", () => resolve("beforeprint fired"), { once: true }); window.print(); resolve("window.print() returned"); })`,
      4000,
    ).then((result) => {
      settled = result;
    });
    await (await remotePage()).waitForTimeout(5000).catch(() => undefined);
    record("Print (window.print)", settled);
  });
});
