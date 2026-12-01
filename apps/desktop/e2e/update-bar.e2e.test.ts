// End-to-end: the start after a quit that could not install an update says so once in the bar at
// the top of the window, which needs no permission of the system. Closing the bar ends it for this
// run, and the next start stays quiet; the app's status keeps its sentence.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test writes the app's note on disk.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server is the remote page.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app and its data on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, expect, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

let server: NodeHttp.Server;
let origin: string;
let userData: string;
let app: ElectronApplication | undefined;

const launch = async (): Promise<ElectronApplication> => {
  const started = await _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, "..")],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: `${origin}/`,
    },
  });
  await started.firstWindow();
  return started;
};

beforeAll(async () => {
  server = NodeHttp.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>page</title><p>page</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  origin = `http://127.0.0.1:${address.port}`;
  userData = temporaryUserData();
  // A Mac asked for an administrator when the person quit, and nobody allowed it.
  NodeFS.writeFileSync(
    NodePath.join(userData, "update-not-installed.json"),
    JSON.stringify({ version: "99.0.0", reason: "administrator", noticed: false }),
  );
});

afterAll(async () => {
  await app?.close();
  removeUserData(userData);
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

describe("Lazurio App GEN4's bar after an update that could not install", () => {
  it("says once that the update waits for an administrator, until the person closes it", async () => {
    app = await launch();
    const bar = await localPage(app, "view=agent-bar");
    const update = bar.locator('[data-agent-bar="update"][data-update-reason="administrator"]');
    await update.waitFor();
    assert.match(
      await update.innerText(),
      /Version 99\.0\.0 is waiting to install: on this Mac an administrator has to allow it\.|Verze 99\.0\.0 čeká na instalaci: na tomto Macu ji musí povolit správce\./u,
    );
    // An unpackaged app never has an update ready: the bar offers the app's status, where the
    // Updates section says why, and opening it works.
    assert.strictEqual(await update.locator('[data-action="update-install"]').count(), 0);
    const columnVisible = () =>
      app?.evaluate(({ BaseWindow }) =>
        BaseWindow.getAllWindows()[0]?.contentView.children[0]?.getVisible(),
      );
    assert.isFalse(await columnVisible());
    await update.locator('[data-action="update-show-status"]').click();
    await expect.poll(columnVisible).toBe(true);
    await update.locator('[data-action="update-bar-close"]').click();
    await bar.locator('[data-agent-bar="none"]').waitFor({ state: "attached" });
    // The status keeps the note for the Updates section.
    const status = await bar.evaluate(() => window.lazurio.status());
    assert.isNull(status.updateWaits);
    assert.deepStrictEqual(status.updates.notInstalled, {
      version: "99.0.0",
      reason: "administrator",
    });
  });

  it("stays quiet at the next start of the same build", async () => {
    await app?.close();
    app = await launch();
    const bar = await localPage(app, "view=agent-bar");
    const status = await bar.evaluate(() => window.lazurio.status());
    assert.isNull(status.updateWaits);
    assert.strictEqual(await bar.locator('[data-agent-bar="update"]').count(), 0);
  });
});
