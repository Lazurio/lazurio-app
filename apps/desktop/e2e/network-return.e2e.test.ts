// End-to-end: a start without a network. The window's first page fails, says why, and loads again by
// itself once its host answers, in every tab, in a window hidden at the start too: by the clock,
// when the computer wakes, and when the system reports the network again. An address the first page
// led to is not loaded again by itself, and a server's own error stays. The clock's longer pauses
// and an hour without a network are in NetworkReturn.test.ts.
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server serves the remote page.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { coverIs } from "./cover.ts";
import { localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

let server: NodeHttp.Server;
let port: number;
let userData: string;
let app: ElectronApplication;
// How the host answers its first page, once it listens.
let answer: NodeHttp.RequestListener;
// The page's requests, each by its method and address.
const requests: Array<string> = [];

const listens = (on: number) =>
  new Promise<number>((resolve) =>
    server.listen(on, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("no server address");
      resolve(address.port);
    }),
  );
const closes = () =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

const launch = async (...extra: ReadonlyArray<string>) => {
  app = await _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, ".."), ...extra],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: `http://127.0.0.1:${port}/`,
    },
  });
  await localPage(app, "view=tabs");
};

beforeEach(async () => {
  requests.length = 0;
  answer = (_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Overview</title><p>overview</p>");
  };
  server = NodeHttp.createServer((request, response) => {
    if (request.url === "/favicon.ico") {
      response.writeHead(404);
      response.end();
      return;
    }
    requests.push(`${request.method} ${request.url}`);
    answer(request, response);
  });
  // The host's address, away until the test brings it back.
  port = await listens(0);
  await closes();
  userData = temporaryUserData();
});

afterEach(async () => {
  await app?.close();
  removeUserData(userData);
  await closes();
});

// A new tab, once its page has failed for want of its host.
const failingTab = async () => {
  const newTab = await app.evaluateHandle(({ app: electronApp }) => ({
    failed: new Promise<number>((resolve) => {
      electronApp.once("web-contents-created", (_event, contents) =>
        contents.once("did-fail-load", (_failed, code) => resolve(code)),
      );
    }),
  }));
  const strip = await localPage(app, "view=tabs");
  await strip.evaluate(() => window.lazurio.tabs.command({ _tag: "New" }));
  assert.strictEqual(await newTab.evaluate(({ failed }) => failed), -102);
  // The app's page left with the tab before, and shows again once this one's reason has loaded.
  await coverIs(app, { visible: true, problem: "failed" });
};

// Every tab's page, once all show the overview.
const everyTabShows = () =>
  app.evaluate(async ({ webContents }, address) => {
    const pages = () =>
      webContents.getAllWebContents().filter((each) => !each.getURL().startsWith("lazurio-app:"));
    const shows = (contents: Electron.WebContents) =>
      contents.getURL() === address && contents.getTitle() === "Overview" && !contents.isLoading();
    for (const contents of pages()) {
      while (!shows(contents)) {
        await new Promise<void>((resolve) =>
          contents.once("did-stop-loading", () => setImmediate(resolve)),
        );
      }
    }
    return pages().map((contents) => contents.navigationHistory.canGoBack());
  }, `http://127.0.0.1:${port}/`);

describe("Lazurio App started without a network", () => {
  it("loads its first page by itself once the host answers, by the clock alone", async () => {
    await launch();
    await coverIs(app, { visible: true, problem: "failed" });
    await listens(port);
    assert.deepStrictEqual(await everyTabShows(), [false]);
    assert.isTrue((await coverIs(app, { visible: false })).remoteVisible);
    assert.deepStrictEqual(requests, ["GET /"]);
  });

  it("loads every tab of a window hidden at the start when the computer wakes", async () => {
    await launch("--hidden");
    await coverIs(app, { visible: true, problem: "failed" });
    await failingTab();
    await listens(port);
    await app.evaluate(({ powerMonitor }) => powerMonitor.emit("resume"));
    assert.deepStrictEqual(await everyTabShows(), [false, false]);
    assert.deepStrictEqual(requests, ["GET /", "GET /"]);
    // Nothing of it opens the window.
    assert.isFalse(
      await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0]?.isVisible()),
    );
  });

  it("leaves an address the first page led to, and a server's own error, to the person", async () => {
    // The first page leads to a callback with a one-time code, on a host that is not found.
    answer = (_request, response) => {
      response.writeHead(302, {
        location: "https://overview.e2e.lazurio.io/oauth2/callback?code=1",
      });
      response.end();
    };
    await listens(port);
    await launch("--host-resolver-rules=MAP overview.e2e.lazurio.io ~NOTFOUND");
    await coverIs(app, { visible: true, problem: "failed" });
    assert.deepStrictEqual(requests, ["GET /"]);
    await closes();
    // A tab opened later waits for the network, and its attempts come after any of the first one's.
    await failingTab();
    answer = (_request, response) => {
      response.writeHead(503, { "content-type": "text/html" });
      response.end("<!doctype html><title>Down</title><p>down for repairs</p>");
    };
    await listens(port);
    await app.evaluate(({ powerMonitor }) => powerMonitor.emit("resume"));
    await coverIs(app, { visible: false });
    assert.deepStrictEqual(requests, ["GET /", "GET /"]);
    const strip = await localPage(app, "view=tabs");
    assert.deepStrictEqual((await strip.evaluate(() => window.lazurio.status())).page, {
      outcome: "shown",
      responseCode: 503,
    });
  });
});
