// End-to-end: a main-frame navigation that neither commits nor fails shows the slow-loading
// cover instead of leaving the window blank, keeps loading in the background so a late answer
// uncovers automatically, lets Retry and Back recover even after repeated stalls, cancels on
// downloads, and logs navigation start/stall/end with host only (never path or query).
// @effect-diagnostics-next-line nodeBuiltinImport:off - Reading main.log and download files in temp userData.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server simulates stalled, late, and download responses.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTPS server simulates a stalling Environment behind the fake tailnet helper.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolving the desktop app and temp userData paths.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication, type Page } from "playwright-core";

import { selfSigned } from "./certificate.ts";
import { columnPage, localPage } from "./local-page.ts";
import { coverIs } from "./cover.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

let server: NodeHttp.Server;
let userData: string;
let downloadsDir: string;
let app: ElectronApplication;
let column: Page;
let cover: Page;
let origin: string;
let firstAddress: string;
const pendingResponses: Array<NodeHttp.ServerResponse> = [];
const pendingByPath = new Map<string, Array<NodeHttp.ServerResponse>>();
const pendingWaiters = new Map<string, Array<(response: NodeHttp.ServerResponse) => void>>();

const holdPendingResponse = (path: string, response: NodeHttp.ServerResponse) => {
  pendingResponses.push(response);
  const waiter = pendingWaiters.get(path)?.shift();
  if (waiter !== undefined) {
    waiter(response);
    return;
  }
  const queued = pendingByPath.get(path);
  if (queued !== undefined) {
    queued.push(response);
  } else {
    pendingByPath.set(path, [response]);
  }
};

// Waits for a held request on `path` even if the stall timer fired before the request reached the
// test server (for example while Chromium's network service initializes on a busy runner).
const waitForPendingResponse = (path: string): Promise<NodeHttp.ServerResponse> => {
  const ready = pendingByPath.get(path)?.shift();
  if (ready !== undefined) return Promise.resolve(ready);
  return new Promise<NodeHttp.ServerResponse>((resolve) => {
    const waiters = pendingWaiters.get(path);
    if (waiters !== undefined) {
      waiters.push(resolve);
    } else {
      pendingWaiters.set(path, [resolve]);
    }
  });
};

let releaseRetryOnRequest = false;
let releaseFirstOnRequest = false;

beforeAll(async () => {
  server = NodeHttp.createServer((request, response) => {
    const parsed = new URL(request.url ?? "/", "http://127.0.0.1");
    if (parsed.pathname === "/first") {
      if (releaseFirstOnRequest) {
        response.writeHead(200, { "content-type": "text/html" });
        response.end("<!doctype html><title>overview</title><p>overview-page</p>");
        return;
      }
      holdPendingResponse(parsed.pathname, response);
      return;
    }
    if (parsed.pathname === "/hang-retry") {
      if (releaseRetryOnRequest) {
        response.writeHead(200, { "content-type": "text/html" });
        response.end("<!doctype html><title>retried</title><p>retried-ok</p>");
        return;
      }
      holdPendingResponse(parsed.pathname, response);
      return;
    }
    if (parsed.pathname === "/hang-always") {
      holdPendingResponse(parsed.pathname, response);
      return;
    }
    if (parsed.pathname === "/download") {
      const part = "x".repeat(1024);
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-disposition": 'attachment; filename="report.txt"',
        "content-length": String(part.length * 2),
      });
      response.write(part);
      // @effect-diagnostics-next-line globalTimers:off - A plain HTTP server streams the download body past the stall threshold.
      const timer = setTimeout(() => response.end(part), 600);
      response.on("close", () => clearTimeout(timer));
      return;
    }
    if (parsed.pathname === "/slow-download") {
      holdPendingResponse(parsed.pathname, response);
      return;
    }
    if (parsed.pathname === "/with-slow-image") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        '<!doctype html><title>with-image</title><p>with-image</p><img id="slow-img" src="/slow-image">',
      );
      return;
    }
    if (parsed.pathname === "/slow-image") {
      // @effect-diagnostics-next-line globalTimers:off - A plain HTTP server holds the subresource past the stall threshold.
      const timer = setTimeout(() => {
        response.writeHead(200, { "content-type": "image/svg+xml" });
        response.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
      }, 600);
      response.on("close", () => clearTimeout(timer));
      return;
    }
    response.writeHead(request.url === "/favicon.ico" ? 404 : 200, { "content-type": "text/html" });
    response.end("<!doctype html><title>ok</title><p>ok</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  origin = `http://127.0.0.1:${address.port}`;
  firstAddress = `${origin}/first`;
  userData = temporaryUserData();
  downloadsDir = NodePath.join(userData, "downloads");
  NodeFS.mkdirSync(downloadsDir, { recursive: true });
  const env = { ...process.env };
  delete env["ELECTRON_RUN_AS_NODE"];
  app = await _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, "..")],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: firstAddress,
      LAZURIO_APP_E2E_DOWNLOADS: downloadsDir,
      LAZURIO_APP_E2E_STALL_MS: "400",
    },
  });
  await app.firstWindow();
  column = await columnPage(app);
  cover = await localPage(app, "#waiting");
});

afterAll(async () => {
  for (const response of pendingResponses) {
    response.destroy();
  }
  await app?.close();
  removeUserData(userData);
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

const waitForPageOutcome = (expected: "slow" | "shown") =>
  column.evaluate(
    (want) =>
      new Promise<void>((resolve) => {
        const stop = window.lazurio.onStatus((status) => {
          if (status.page.outcome === want) {
            stop();
            resolve();
          }
        });
        void window.lazurio.status().then((status) => {
          if (status.page.outcome === want) {
            stop();
            resolve();
          }
        });
      }),
    expected,
  );

const viewsState = () =>
  app.evaluate(({ BaseWindow }) => {
    const views = BaseWindow.getAllWindows()[0]?.contentView.children ?? [];
    const remote = views[1] as Electron.WebContentsView | undefined;
    const cover = views[2] as Electron.WebContentsView | undefined;
    if (remote === undefined || cover === undefined) throw new Error("no remote or cover view");
    return {
      remoteVisible: remote.getVisible(),
      coverVisible: cover.getVisible(),
      coverUrl: cover.webContents.getURL(),
    };
  });

const viewsOnceShowing = async (expected: "cover" | "page") => {
  await waitForPageOutcome(expected === "cover" ? "slow" : "shown");
  return coverIs(app, { visible: expected === "cover" });
};

describe("Lazurio App GEN4 when a navigation stalls", () => {
  it("shows the slow cover on a stalled first load and uncovers automatically on a late answer", async () => {
    const covered = await viewsOnceShowing("cover");
    assert.isFalse(covered.remoteVisible);
    assert.include(covered.coverUrl, "problem=slow");
    await cover.locator('main[data-problem="slow"]').waitFor();
    const text = await cover.locator("main").innerText();
    assert.match(text, /taking longer than usual|načítá déle než obvykle/u);
    assert.match(text, /Please wait a little longer|Ještě chvíli počkejte/u);
    assert.include(text, "127.0.0.1");
    assert.deepStrictEqual((await column.evaluate(() => window.lazurio.status())).page, {
      outcome: "slow",
    });

    // Release the hanging first response once it has reached the test server: the in-flight
    // navigation commits and hides the cover.
    const pendingFirst = await waitForPendingResponse("/first");
    releaseFirstOnRequest = true;
    pendingFirst.writeHead(200, { "content-type": "text/html" });
    pendingFirst.end("<!doctype html><title>overview</title><p>overview-page</p>");

    const shown = await viewsOnceShowing("page");
    assert.isTrue(shown.remoteVisible);
    assert.isFalse(shown.coverVisible);
    assert.deepStrictEqual((await column.evaluate(() => window.lazurio.status())).page, {
      outcome: "shown",
      responseCode: 200,
    });
  });

  it("covers a stalled navigation from a loaded page and recovers via Retry", async () => {
    const secretPath = `${origin}/hang-retry?secret=never-log-this-token`;
    await app.evaluate(({ BaseWindow }, address) => {
      const remote = BaseWindow.getAllWindows()[0]?.contentView.children[1] as
        | Electron.WebContentsView
        | undefined;
      void remote?.webContents.loadURL(address).catch(() => undefined);
    }, secretPath);

    const covered = await viewsOnceShowing("cover");
    assert.isFalse(covered.remoteVisible);
    assert.include(covered.coverUrl, "problem=slow");
    await cover.locator('main[data-problem="slow"]').waitFor();
    await waitForPendingResponse("/hang-retry");

    releaseRetryOnRequest = true;
    await cover.locator('[data-action="page-retry"]').click();
    const shown = await viewsOnceShowing("page");
    assert.isTrue(shown.remoteVisible);
    assert.isFalse(shown.coverVisible);
    assert.deepStrictEqual((await column.evaluate(() => window.lazurio.status())).page, {
      outcome: "shown",
      responseCode: 200,
    });
  });

  it("unlocks actions after a repeated stall on Retry and lets Back return to the Overview", async () => {
    await app.evaluate(({ BaseWindow }, address) => {
      const remote = BaseWindow.getAllWindows()[0]?.contentView.children[1] as
        | Electron.WebContentsView
        | undefined;
      void remote?.webContents.loadURL(address).catch(() => undefined);
    }, `${origin}/hang-always`);

    await viewsOnceShowing("cover");
    await cover.locator('main[data-problem="slow"]').waitFor();
    await waitForPendingResponse("/hang-always");

    // Retry while /hang-always still hangs: Retry settles once the new attempt stalls too,
    // keeping Back to the Overview enabled and clickable.
    await cover.locator('[data-action="page-retry"]').click();
    const backButton = cover.locator('[data-action="page-first"]');
    await backButton.waitFor({ state: "visible" });
    await backButton.click();

    const shown = await viewsOnceShowing("page");
    assert.isTrue(shown.remoteVisible);
    assert.isFalse(shown.coverVisible);
    const currentUrl = await app.evaluate(({ BaseWindow }) => {
      const remote = BaseWindow.getAllWindows()[0]?.contentView.children[1] as
        | Electron.WebContentsView
        | undefined;
      return remote?.webContents.getURL() ?? "";
    });
    assert.strictEqual(currentUrl, firstAddress);
  });

  it("cancels the stall timer on a download, uncovers after a late download, and logs host only", async () => {
    const logPath = NodePath.join(userData, "logs", "main.log");
    const stallsBeforeFastDownload = (
      NodeFS.readFileSync(logPath, "utf8").match(/navigation stalled/gu) ?? []
    ).length;

    const downloadDone = app.evaluate(({ BaseWindow, session }, address) => {
      const remoteSession = session.fromPartition("persist:lazurio-remote");
      const remote = BaseWindow.getAllWindows()[0]?.contentView.children[1] as
        | Electron.WebContentsView
        | undefined;
      return new Promise<string>((resolve) => {
        remoteSession.once("will-download", (_event, item) => {
          item.once("done", (_done, state) => resolve(state));
        });
        void remote?.webContents.loadURL(address).catch(() => undefined);
      });
    }, `${origin}/download`);
    assert.strictEqual(await downloadDone, "completed");

    const state = await viewsState();
    assert.isTrue(state.remoteVisible);
    assert.isFalse(state.coverVisible);
    assert.strictEqual(
      (NodeFS.readFileSync(logPath, "utf8").match(/navigation stalled/gu) ?? []).length,
      stallsBeforeFastDownload,
    );

    // A slow download whose headers arrive only after the stall cover appeared must also uncover
    // back to the loaded page once the download takes over.
    const lateDownloadDone = app.evaluate(({ BaseWindow, session }, address) => {
      const remoteSession = session.fromPartition("persist:lazurio-remote");
      const remote = BaseWindow.getAllWindows()[0]?.contentView.children[1] as
        | Electron.WebContentsView
        | undefined;
      return new Promise<string>((resolve) => {
        remoteSession.once("will-download", (_event, item) => {
          item.once("done", (_done, state) => resolve(state));
        });
        void remote?.webContents.loadURL(address).catch(() => undefined);
      });
    }, `${origin}/slow-download`);
    await viewsOnceShowing("cover");
    const pendingSlowDownload = await waitForPendingResponse("/slow-download");
    pendingSlowDownload.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-disposition": 'attachment; filename="late.txt"',
    });
    pendingSlowDownload.end("late-download");
    assert.strictEqual(await lateDownloadDone, "completed");

    const restored = await viewsOnceShowing("page");
    assert.isTrue(restored.remoteVisible);
    assert.isFalse(restored.coverVisible);
    assert.deepStrictEqual((await column.evaluate(() => window.lazurio.status())).page, {
      outcome: "shown",
      responseCode: 200,
    });

    const logText = NodeFS.readFileSync(logPath, "utf8");
    assert.include(logText, "navigation started");
    assert.include(logText, "navigation stalled");
    assert.include(logText, "navigation ended");
    assert.include(logText, "waitedMs");
    assert.match(logText, /outcome[^\n]*(?:download|aborted|stopped)/u);
    assert.include(logText, "127.0.0.1");
    assert.notInclude(logText, "never-log-this-token");
    assert.notInclude(logText, "/hang-retry");
  });

  it("does not show the slow cover over a committed page with a slow image", async () => {
    const logPath = NodePath.join(userData, "logs", "main.log");
    const stallsBefore = (NodeFS.readFileSync(logPath, "utf8").match(/navigation stalled/gu) ?? [])
      .length;

    await app.evaluate(({ BaseWindow }, address) => {
      const remote = BaseWindow.getAllWindows()[0]?.contentView.children[1] as
        | Electron.WebContentsView
        | undefined;
      if (remote === undefined) throw new Error("no remote view");
      return new Promise<void>((resolve) => {
        remote.webContents.once("did-stop-loading", () => resolve());
        void remote.webContents.loadURL(address).catch(() => undefined);
      });
    }, `${origin}/with-slow-image`);

    const state = await viewsState();
    assert.isTrue(state.remoteVisible);
    assert.isFalse(state.coverVisible);
    assert.deepStrictEqual((await column.evaluate(() => window.lazurio.status())).page, {
      outcome: "shown",
      responseCode: 200,
    });
    assert.strictEqual(
      (NodeFS.readFileSync(logPath, "utf8").match(/navigation stalled/gu) ?? []).length,
      stallsBefore,
    );
  });
});

const TAILNET_ENVIRONMENT = "https://launchpad.e2e.lazurio.io/";

const listenServer = async (target: NodeHttp.Server | NodeHttps.Server): Promise<number> => {
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const address = target.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  return address.port;
};

describe("Lazurio App GEN4 when a waiting tailnet retry stalls", () => {
  let environmentServer: NodeHttps.Server;
  let overviewServer: NodeHttp.Server;
  let controlServer: NodeHttp.Server;
  let tailnetUserData: string;
  let refuseFile: string;
  let tailnetApp: ElectronApplication;
  let tailnetColumn: Page;
  let tailnetCover: Page;
  let overviewUrl: string;
  const hangingEnvironmentResponses: Array<NodeHttp.ServerResponse> = [];

  beforeAll(async () => {
    const { cert, key } = selfSigned(["launchpad.e2e.lazurio.io"]);
    environmentServer = NodeHttps.createServer({ cert, key }, (_request, response) => {
      hangingEnvironmentResponses.push(response);
    });
    const environmentPort = await listenServer(environmentServer);
    overviewServer = NodeHttp.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        `<!doctype html><title>Overview</title><a href="${TAILNET_ENVIRONMENT}">Environment</a>`,
      );
    });
    overviewUrl = `http://127.0.0.1:${await listenServer(overviewServer)}/`;
    controlServer = NodeHttp.createServer((_request, response) => response.end());
    const controlPort = await listenServer(controlServer);

    tailnetUserData = temporaryUserData();
    refuseFile = NodePath.join(tailnetUserData, "refuse-tunnels");
    NodeFS.writeFileSync(refuseFile, "");
    const env = { ...process.env };
    delete env["ELECTRON_RUN_AS_NODE"];
    tailnetApp = await _electron.launch({
      args: [NodePath.resolve(import.meta.dirname, ".."), "--ignore-certificate-errors"],
      chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
      env: {
        ...env,
        LAZURIO_APP_E2E: "true",
        LAZURIO_APP_E2E_USER_DATA: tailnetUserData,
        LAZURIO_APP_E2E_REMOTE_URL: overviewUrl,
        LAZURIO_APP_E2E_STALL_MS: "400",
        LAZURIO_APP_E2E_NODE: process.execPath,
        LAZURIO_APP_E2E_TAILNET_HELPER: NodePath.resolve(
          import.meta.dirname,
          "fake-tailnet-helper.ts",
        ),
        LAZURIO_FAKE_RUNNING_URL: `http://127.0.0.1:${controlPort}/running`,
        LAZURIO_FAKE_UPSTREAM: `127.0.0.1:${environmentPort}`,
        LAZURIO_FAKE_REFUSE_WHILE: refuseFile,
        LAZURIO_APP_DEV_TAILNETS: JSON.stringify([
          {
            tailnet: "e2e",
            controlUrl: "https://headscale.e2e.lazurio.invalid",
            hostname: "e2e-app",
            domains: ["e2e.lazurio.io"],
          },
        ]),
      },
    });
    await tailnetApp.firstWindow();
    tailnetColumn = await columnPage(tailnetApp);
    tailnetCover = await localPage(tailnetApp, "#waiting");
  });

  afterAll(async () => {
    for (const response of hangingEnvironmentResponses) response.destroy();
    await tailnetApp?.close();
    removeUserData(tailnetUserData);
    for (const target of [environmentServer, overviewServer, controlServer]) {
      target?.closeAllConnections();
      await new Promise<void>((resolve) => target?.close(() => resolve()));
    }
  });

  it("keeps the tailnet waiting cover instead of overwriting it with the slow cover", async () => {
    await tailnetApp.evaluate(async ({ BaseWindow }, address) => {
      const views = BaseWindow.getAllWindows()[0]?.contentView.children ?? [];
      const remote = views[1] as Electron.WebContentsView | undefined;
      const waitingCover = views[2] as Electron.WebContentsView | undefined;
      if (remote === undefined || waitingCover === undefined) {
        throw new Error("no remote or cover view");
      }
      while (remote.webContents.getURL() !== address || remote.webContents.isLoading()) {
        await new Promise<void>((resolve) => {
          remote.webContents.once("did-stop-loading", () => setImmediate(resolve));
        });
      }
      void remote.webContents.executeJavaScript(`document.querySelector("a").click()`, true);
    }, overviewUrl);
    await coverIs(tailnetApp, { visible: true, problem: "waiting" });
    await tailnetCover.waitForURL(/problem=waiting/u);
    await tailnetCover.locator('main[data-problem="waiting"]').waitFor();
    assert.strictEqual(
      (await tailnetColumn.evaluate(() => window.lazurio.status())).page.outcome,
      "waiting",
    );

    // Let the tunnel connect to the hanging Environment server and retry while pending is active:
    // retryPage resolves once the stall timer fires, yet the waiting cover must remain intact.
    NodeFS.unlinkSync(refuseFile);
    await tailnetCover.evaluate(() => window.lazurio.retryPage());

    const afterStall = await tailnetApp.evaluate(({ BaseWindow }) => {
      const views = BaseWindow.getAllWindows()[0]?.contentView.children ?? [];
      const remote = views[1] as Electron.WebContentsView | undefined;
      const waitingCover = views[2] as Electron.WebContentsView | undefined;
      if (remote === undefined || waitingCover === undefined) {
        throw new Error("no remote or cover view");
      }
      return {
        remoteVisible: remote.getVisible(),
        coverVisible: waitingCover.getVisible(),
        coverUrl: waitingCover.webContents.getURL(),
      };
    });
    assert.isFalse(afterStall.remoteVisible);
    assert.isTrue(afterStall.coverVisible);
    assert.include(afterStall.coverUrl, "problem=waiting");
    assert.notInclude(afterStall.coverUrl, "problem=slow");
    assert.strictEqual(
      (await tailnetColumn.evaluate(() => window.lazurio.status())).page.outcome,
      "waiting",
    );

    const logText = NodeFS.readFileSync(NodePath.join(tailnetUserData, "logs", "main.log"), "utf8");
    assert.match(logText, /navigation stalled[^\n]*launchpad\.e2e\.lazurio\.io/u);
  });
});
