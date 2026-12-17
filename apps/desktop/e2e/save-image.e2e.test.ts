// @effect-diagnostics-next-line nodeBuiltinImport:off - A test-only HTTPS page.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolve the built app.
import * as NodePath from "node:path";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Compare the bytes saved by Chromium.
import * as NodeFS from "node:fs";
import { afterAll, assert, beforeAll, it } from "@effect/vitest";
import * as HostProcess from "@lazurio/app-shared/HostProcess";
import * as Effect from "effect/Effect";
import { _electron, type ElectronApplication } from "playwright-core";
import { selfSigned } from "./certificate.ts";
import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const host = "t3code.env.example.lazurio.io";
const platform = "launchpad.env.example.lazurio.io";
let policy:
  | "allow"
  | "deny"
  | "absent"
  | "foreign"
  | "malformed"
  | "redirect"
  | "copyOnly"
  | "saveOnly" = "deny";
const other = "images.example.test";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
let answer: "png" | "html" | "redirect" | "offline" = "png";
let redirected = false;
let app: ElectronApplication;
let server: NodeHttps.Server;
let userData: string;
let downloads: string;
beforeAll(async () => {
  const hosts = [host, other, platform];
  server = NodeHttps.createServer(selfSigned(hosts), (request, response) => {
    if (request.headers.host === platform) {
      if (
        request.method !== "GET" ||
        request.url !== "/api/desktop/chat-image-actions" ||
        policy === "absent"
      ) {
        response.writeHead(404);
        response.end();
        return;
      }
      if (policy === "redirect") {
        response.writeHead(302, { location: "/unexpected" });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(
        JSON.stringify({
          schema: "lazurio.chat-image-actions.v1",
          chatOrigin:
            policy === "foreign" ? "https://t3code.other.example.lazurio.io" : "https://" + host,
          download: policy === "malformed" ? "false" : policy !== "deny" && policy !== "copyOnly",
          copyAddress: policy !== "deny" && policy !== "saveOnly",
        }),
      );
      return;
    }
    if (request.url === "/unexpected") redirected = true;
    if (request.url === "/image.png") {
      if (answer === "redirect") {
        response.writeHead(302, { location: "/unexpected" });
        response.end();
        return;
      }
      if (answer === "offline") {
        response.destroy();
        return;
      }
      if (answer === "html") {
        response.writeHead(200, { "content-type": "image/png" });
        response.end("<html>sign in</html>");
        return;
      }
      response.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
      response.end(png);
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    const image = `<img tabindex="0" style="width:100px;height:100px" src="https://${other}/image.png">`;
    // A linked image in a subframe still opens the ordinary link menu. Inspect
    // that actual menu to prove neither native image action was added.
    response.end(
      request.url === "/frame"
        ? `<!doctype html><a href="/link">${image}</a>`
        : `<!doctype html>${image}`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no test port");
  userData = temporaryUserData();
  downloads = NodePath.join(userData, "downloads");
  NodeFS.mkdirSync(downloads);
  app = await _electron.launch({
    args: [
      NodePath.resolve(import.meta.dirname, ".."),
      "--ignore-certificate-errors",
      `--host-resolver-rules=${hosts.map((name) => `MAP ${name} 127.0.0.1:${address.port}`).join(", ")}`,
    ],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: `https://${host}/`,
      LAZURIO_APP_E2E_DOWNLOADS: downloads,
    },
  });
});
afterAll(async () => {
  await app?.close();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  removeUserData(userData);
});

it("gates saving and copying separately on the current Environment, denying unknown policy", async () => {
  const page = await localPage(app, host);
  await page.locator("img").evaluate((image: HTMLImageElement) => image.decode());
  for (const [mode, save, copy] of [
    ["deny", false, false],
    ["absent", false, false],
    ["foreign", false, false],
    ["malformed", false, false],
    ["redirect", false, false],
    ["saveOnly", true, false],
    ["copyOnly", false, true],
    ["allow", true, true],
  ] as const) {
    policy = mode;
    await app.evaluate(({ webContents, Menu, clipboard }, name) => {
      const view = webContents.getAllWebContents().find((w) => w.getURL().includes(name));
      if (!view) throw new Error("no page");
      view.focus();
      Reflect.set(
        globalThis,
        "actions",
        new Promise<boolean[]>((resolve) => {
          Reflect.set(Menu.prototype, "popup", function (this: Electron.Menu) {
            const save = this.items.find((item) =>
              ["Save image as…", "Uložit obrázek jako…"].includes(item.label),
            );
            const copy = this.items.find((item) =>
              ["Copy image address", "Kopírovat adresu obrázku"].includes(item.label),
            );
            if (!save || !copy) throw new Error("missing image actions");
            resolve([save.enabled, copy.enabled]);
            if (copy.enabled && copy.click) {
              Reflect.set(
                globalThis,
                "copyResult",
                new Promise<string>((done) => {
                  Reflect.set(clipboard, "writeText", done);
                  Reflect.apply(copy.click, copy, []);
                }),
              );
            }
          });
        }),
      );
    }, host);
    await page.locator("img").click({ button: "right" });
    assert.deepStrictEqual(
      await app.evaluate(() => Reflect.get(globalThis, "actions") as Promise<boolean[]>),
      [save, copy],
      mode,
    );
    if (copy)
      assert.strictEqual(
        await app.evaluate(() => Reflect.get(globalThis, "copyResult") as Promise<string>),
        "https://" + other + "/image.png",
      );
    assert.deepStrictEqual(NodeFS.readdirSync(downloads), []);
  }
});

const verifyKeyboard = async (system: NodeJS.Platform) => {
  policy = "allow";
  const page = await localPage(app, host);
  await page.reload();
  await page.locator("img").evaluate((image: HTMLImageElement) => image.decode());
  assert.include(await page.evaluate(() => navigator.userAgent), "LazurioImageSave/1");
  const canRead = () =>
    page.evaluate(async () =>
      // @effect-diagnostics-next-line globalFetch:off - Browser CORS is the behavior under test.
      fetch(document.images[0]?.src ?? "").then(
        () => true,
        () => false,
      ),
    );
  assert.isFalse(await canRead());
  const prepare = async (cancel = false) => {
    await app.evaluate(
      ({ webContents, Menu, dialog }, { name, cancel }) => {
        const view = webContents.getAllWebContents().find((w) => w.getURL().includes(name));
        if (!view) throw new Error("no page");
        view.focus();
        // Keep the real Menu and its actions. Substitute only the OS picker.
        Reflect.set(
          globalThis,
          "imageMenu",
          new Promise<string>((resolve) => {
            const download = (_event: Electron.Event, item: Electron.DownloadItem) => {
              item.once("done", (_e, result) => resolve(result));
              if (cancel) item.cancel();
            };
            Reflect.set(dialog, "showMessageBox", () => {
              view.session.off("will-download", download);
              resolve("warning");
              return Promise.resolve({ response: 0 });
            });
            Reflect.set(Menu.prototype, "popup", function (this: Electron.Menu) {
              const save = this.items.find(
                (item) => item.label === "Save image as…" || item.label === "Uložit obrázek jako…",
              );
              if (!save?.click) {
                const copy = this.items.some((item) =>
                  ["Copy image address", "Kopírovat adresu obrázku"].includes(item.label),
                );
                return resolve(copy ? "unexpected copy" : "no image actions");
              }
              if (!save.enabled) return resolve("save disabled");
              view.session.once("will-download", download);
              Reflect.apply(save.click, save, []);
            });
          }),
        );
      },
      { name: host, cancel },
    );
  };
  const outcome = () => app.evaluate(() => Reflect.get(globalThis, "imageMenu") as Promise<string>);
  // Chromium disables Shift+F10 on macOS. AppKit maps the keyboard shortcut
  // outside text inputs to the Context Menu key. Playwright sends keys directly
  // to Chromium, so send that key on macOS and exercise both paths on Linux.
  await prepare(true);
  await page.keyboard.press("Tab");
  assert.isTrue(await page.evaluate(() => document.activeElement === document.images[0]));
  await page.keyboard.press(system === "darwin" ? "ContextMenu" : "Shift+F10");
  assert.strictEqual(await outcome(), "cancelled");
  assert.deepStrictEqual(NodeFS.readdirSync(downloads), []);
  assert.isTrue(await page.evaluate(() => document.activeElement === document.images[0]));
  await prepare();
  await page.keyboard.press(system === "win32" ? "Shift+F10" : "ContextMenu");
  assert.strictEqual(await outcome(), "completed");
  const names = NodeFS.readdirSync(downloads);
  assert.lengthOf(names, 1);
  assert.isTrue(NodeFS.readFileSync(NodePath.join(downloads, names[0] ?? "")).equals(png));
  assert.isFalse(await canRead());
  for (const failure of ["html", "redirect", "offline"] as const) {
    answer = failure;
    await prepare();
    await page.locator("img").click({ button: "right" });
    assert.strictEqual(await outcome(), "warning");
    assert.isFalse(redirected);
    assert.deepStrictEqual(NodeFS.readdirSync(downloads), names);
  }
  answer = "png";
  await page.evaluate((name) => {
    const frame = document.createElement("iframe");
    frame.src = "https://" + name + "/frame";
    document.body.append(frame);
  }, host);
  await prepare();
  await page.frameLocator("iframe").locator("img").click({ button: "right" });
  assert.strictEqual(await outcome(), "no image actions");
};

it.effect(
  "offers the selected image on the keyboard and saves its bytes without granting the page a read",
  () =>
    Effect.flatMap(HostProcess.Platform, (system) => Effect.promise(() => verifyKeyboard(system))),
);
