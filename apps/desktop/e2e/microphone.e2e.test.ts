// @effect-diagnostics-next-line nodeBuiltinImport:off - A test-only HTTPS page.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolve the built app.
import * as NodePath from "node:path";
import { afterAll, assert, beforeAll, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";
import { selfSigned } from "./certificate.ts";
import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const host = "t3code.env.example.lazurio.io";
const other = "notes.env.example.lazurio.io";
let app: ElectronApplication;
let server: NodeHttps.Server;
let userData: string;
beforeAll(async () => {
  const hosts = [host, other];
  server = NodeHttps.createServer(selfSigned(hosts), (request, response) => {
    if (request.url === "/restricted") response.setHeader("Permissions-Policy", "microphone=()");
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><button id="audio">Dictate</button><button id="both">Both</button>
    <output></output><script>
    async function ask(video) {
      const out = document.querySelector("output");
      out.textContent="";
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio:true,video });
        window.track = stream.getAudioTracks()[0];
        out.textContent = window.track.readyState;
      } catch(error) { out.textContent=error.name; }
    }
    audio.onclick=()=>ask(false);
    both.onclick=()=>ask(true);
    </script>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no test port");
  userData = temporaryUserData();
  app = await _electron.launch({
    args: [
      NodePath.resolve(import.meta.dirname, ".."),
      "--use-fake-device-for-media-stream",
      "--ignore-certificate-errors",
      `--host-resolver-rules=${hosts.map((name) => `MAP ${name} 127.0.0.1:${address.port}`).join(", ")}`,
    ],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: `https://${host}/`,
    },
  });
});
afterAll(async () => {
  await app?.close();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  removeUserData(userData);
});

it("asks on a click, isolates audio consent, remembers it and lets the person revoke it", async () => {
  const page = await localPage(app, host);
  const strip = await localPage(app, "view=tabs");
  await app.evaluate(({ dialog, systemPreferences }) => {
    const prompts: string[] = [];
    Reflect.set(globalThis, "micPrompts", prompts);
    Reflect.set(systemPreferences, "getMediaAccessStatus", () => "granted");
    Reflect.set(
      dialog,
      "showMessageBox",
      (_parent: unknown, options: Electron.MessageBoxOptions) => {
        prompts.push(options.detail?.split("\n").at(-1) ?? "");
        return Promise.resolve({ response: prompts.length === 1 ? 1 : 0, checkboxChecked: true });
      },
    );
  });
  const prompts = () => app.evaluate(() => Reflect.get(globalThis, "micPrompts") as string[]);
  const request = async (id: string) => {
    await page.locator(id).click();
    await page.locator("output:not(:empty)").waitFor();
    return page.locator("output").textContent();
  };
  assert.strictEqual(
    await page.evaluate("ask(false).then(()=>document.querySelector('output').textContent)"),
    "NotAllowedError",
  );
  assert.strictEqual(await request("#both"), "NotAllowedError");
  assert.deepStrictEqual(await prompts(), []);
  assert.strictEqual(await request("#audio"), "live");
  assert.deepStrictEqual(await prompts(), [`https://${host}`]);
  // Even explicitly delegated media in a child frame must not use the top-level grant.
  for (const child of [host, other]) {
    await page.evaluate((name) => {
      const frame = document.createElement("iframe");
      frame.allow = "microphone";
      frame.src = "https://" + name + "/frame";
      document.body.append(frame);
    }, child);
    const frame = page.frameLocator("iframe");
    await frame.locator("#audio").click();
    await frame.locator("output:not(:empty)").waitFor();
    assert.strictEqual(await frame.locator("output").textContent(), "NotAllowedError");
    await page.locator("iframe").evaluate((element) => element.remove());
  }
  await page.goto(`https://${host}/restricted`);
  assert.strictEqual(await request("#audio"), "NotAllowedError");
  await page.goto(`https://${host}/`);
  assert.strictEqual(await request("#audio"), "live");
  assert.strictEqual(await request("#both"), "NotAllowedError");
  assert.lengthOf(await prompts(), 1);
  await strip.locator('[data-action="tab-microphone"]').click();
  await strip.locator('[data-action="forget-microphone"]').focus();
  await Promise.all([page.waitForEvent("load"), strip.keyboard.press("Enter")]);
  assert.strictEqual(await request("#audio"), "NotAllowedError");
  assert.strictEqual(await request("#audio"), "NotAllowedError");
  assert.lengthOf(await prompts(), 2);
  await page.goto(`https://${other}/`);
  assert.strictEqual(await request("#audio"), "NotAllowedError");
  assert.deepStrictEqual(await prompts(), [
    `https://${host}`,
    `https://${host}`,
    `https://${other}`,
  ]);
});
