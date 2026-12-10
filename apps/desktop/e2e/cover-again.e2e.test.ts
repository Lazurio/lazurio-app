// End-to-end: the wait for the app's page in the page's place (coverIs) also sees a cover the
// window shows again from an address it has already loaded, which takes no load and no event of
// the cover: a second stalled navigation to the same host shows the same slow cover again.
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server is the main window's page.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { coverIs } from "./cover.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

let server: NodeHttp.Server;
let userData: string;
let app: ElectronApplication;
let origin = "";
// Answers the test holds back, so the navigations to them stall, and a wait for the next one.
const held: Array<NodeHttp.ServerResponse> = [];
let heldArrived = () => {};

beforeAll(async () => {
  server = NodeHttp.createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path.startsWith("/held")) {
      held.push(response);
      heldArrived();
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>page</title><p>page</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  origin = `http://127.0.0.1:${address.port}`;
  userData = temporaryUserData();
  app = await _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, "..")],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: `${origin}/held-first`,
      LAZURIO_APP_E2E_STALL_MS: "400",
    },
  });
  await app.firstWindow();
});

afterAll(async () => {
  for (const response of held) response.destroy();
  await app?.close();
  removeUserData(userData);
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

// The oldest held answer, once its request has reached the server: on a busy computer the window
// can show its slow cover before that.
const nextHeld = async (): Promise<NodeHttp.ServerResponse> => {
  for (;;) {
    const response = held.shift();
    if (response !== undefined) return response;
    await new Promise<void>((resolve) => {
      heldArrived = resolve;
    });
  }
};

// Navigates the front tab, as a link in its page would.
const navigate = (address: string) =>
  app.evaluate(({ BaseWindow }, to) => {
    const remote = BaseWindow.getAllWindows()[0]?.contentView.children[1] as
      | Electron.WebContentsView
      | undefined;
    if (remote === undefined) throw new Error("no remote view");
    void remote.webContents.loadURL(to).catch(() => undefined);
  }, address);

describe("Lazurio App GEN4 when the same cover shows again", () => {
  it("sees the slow cover the second time, from the address it already loaded", async () => {
    // The first page stalls: the slow cover loads and shows.
    const first = await coverIs(app, { visible: true, problem: "slow" });
    const slowAddress = first.coverUrl;
    // Its late answer uncovers the page.
    (await nextHeld()).end("<!doctype html><title>first</title><p>first</p>");
    await coverIs(app, { visible: false });
    // The second navigation to the same host stalls too: the window shows the same cover again
    // without loading it, and the wait still ends.
    await navigate(`${origin}/held-second`);
    const second = await coverIs(app, { visible: true, problem: "slow" });
    assert.strictEqual(second.coverUrl, slowAddress);
    assert.isFalse(second.remoteVisible);
  });
});
