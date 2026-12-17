// @effect-diagnostics-next-line nodeBuiltinImport:off - A test-only HTTPS page.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolve the built app.
import * as NodePath from "node:path";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Compare the bytes saved by Chromium.
import * as NodeFS from "node:fs";
import { afterAll, assert, beforeAll, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";
import { selfSigned } from "./certificate.ts";
import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const host = "t3code.env.example.lazurio.io";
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
  const hosts = [host, other];
  server = NodeHttps.createServer(selfSigned(hosts), (request, response) => {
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
    response.end(
      `<!doctype html><img tabindex="0" style="width:100px;height:100px" src="https://${other}/image.png">`,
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

it("offers the selected image on the keyboard and saves its bytes without granting the page a read", async () => {
  const page = await localPage(app, host);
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
        let items: Electron.MenuItem[] = [];
        Reflect.set(Menu.prototype, "popup", function (this: Electron.Menu) {
          items = this.items;
        });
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
            view.once("context-menu", () => {
              const save = items.find(
                (item) => item.label === "Save image as…" || item.label === "Uložit obrázek jako…",
              );
              if (!save?.click) return resolve("no menu");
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
  await prepare(true);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+F10");
  assert.strictEqual(await outcome(), "cancelled");
  assert.deepStrictEqual(NodeFS.readdirSync(downloads), []);
  assert.isTrue(await page.evaluate(() => document.activeElement === document.images[0]));
  await prepare();
  await page.keyboard.press("Shift+F10");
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
  assert.strictEqual(await outcome(), "no menu");
});
