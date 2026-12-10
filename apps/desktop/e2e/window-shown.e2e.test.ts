// End-to-end: the path of every day after the first, a start with --hidden at sign-in, then the
// window opened from its shortcut (a second start), closed with its X and opened again. Each time
// the window shows, its page and its status column count themselves visible and have painted
// pixels, not only a window that exists (#36: a blank window after the display was off).
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server serves the remote page.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterAll, afterEach, assert, beforeAll, beforeEach, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { columnPage, localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

let server: NodeHttp.Server;
let userData: string;
let app: ElectronApplication;
let remoteAddress = "";
// The app's standard output: its log says when a Chromium process such as the GPU process ended.
const output: Array<string> = [];

beforeAll(async () => {
  server = NodeHttp.createServer((request, response) => {
    response.writeHead(request.url === "/favicon.ico" ? 404 : 200, { "content-type": "text/html" });
    response.end(
      `<!doctype html><title>remote</title><body style="background:#2a6"><p>remote</p></body>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  remoteAddress = `http://127.0.0.1:${address.port}/`;
  userData = temporaryUserData();
  app = await _electron.launch({
    args: [NodePath.resolve(import.meta.dirname, ".."), "--hidden", "--show-status"],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: remoteAddress,
    },
  });
  app.process().stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  const column = await columnPage(app);
  await column.locator('main[data-status="live"]').waitFor({ state: "attached" });
});

afterAll(async () => {
  await app?.close();
  removeUserData(userData);
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

// The main window, which a second start without arguments shows, as its shortcut does. Resolves
// with the page's address and load when the window showed.
const openFromShortcut = () =>
  app.evaluate(({ app: electronApp, BaseWindow }) => {
    const window = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
    if (window === undefined) throw new Error("no main window");
    const page = window.contentView.children[1] as Electron.WebContentsView | undefined;
    const atShow = () =>
      page === undefined
        ? "no page"
        : `${page.webContents.getURL() || "no address"}${page.webContents.isLoading() ? ", loading" : ""}`;
    const shown = new Promise<string>((resolve) => {
      if (window.isVisible()) resolve(atShow());
      else window.once("show", () => resolve(atShow()));
    });
    electronApp.emit("second-instance", {}, [process.execPath], process.cwd(), {});
    return shown;
  });

// Once the page has loaded its address: whether the column (first view) and the page (second)
// show and count themselves visible, with the page's size and the GPU process for a failure.
const viewsState = () =>
  app.evaluate(async ({ app: electronApp, BaseWindow }, address) => {
    const window = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
    const [column, page] = (window?.contentView.children.slice(0, 2) ??
      []) as Array<Electron.WebContentsView>;
    if (column === undefined || page === undefined) throw new Error("no column or page");
    while (page.webContents.getURL() !== address || page.webContents.isLoading()) {
      await new Promise<void>((resolve) =>
        page.webContents.once("did-stop-loading", () => resolve()),
      );
    }
    const visibilityOf = (view: Electron.WebContentsView) =>
      view.webContents.executeJavaScript(
        `new Promise((resolve) => document.visibilityState === "visible"
            ? resolve("visible")
            : document.addEventListener("visibilitychange", () => resolve(document.visibilityState), { once: true }))`,
      ) as Promise<string>;
    const gpu = electronApp.getAppMetrics().find((metric) => metric.type === "GPU");
    return {
      column: { shown: column.getVisible(), visibility: await visibilityOf(column) },
      page: {
        shown: page.getVisible(),
        address: page.webContents.getURL(),
        visibility: await visibilityOf(page),
      },
      known: [
        `page view ${JSON.stringify(page.getBounds())}`,
        `GPU process ${gpu === undefined ? "none" : `pid ${gpu.pid}`}, compositing ${electronApp.getGPUFeatureStatus().gpu_compositing}`,
      ],
    };
  }, remoteAddress);

// After `frames` frames drawn in each view, what it painted: the page's middle has its background,
// #2a6 (a bitmap is BGRA or RGBA), the column more than one colour. A capture that fails says so
// instead of painted. Waits for drawn frames only: a page that draws none stops the test here.
const paintedViews = (frames: number) =>
  app.evaluate(async ({ BaseWindow }, frames) => {
    const window = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
    const [column, page] = (window?.contentView.children.slice(0, 2) ??
      []) as Array<Electron.WebContentsView>;
    if (column === undefined || page === undefined) throw new Error("no column or page");
    const framesDrawn = (view: Electron.WebContentsView) =>
      view.webContents.executeJavaScript(
        `new Promise((resolve) => { let left = ${frames}; const next = () => (--left === 0 ? resolve(true) : requestAnimationFrame(next)); requestAnimationFrame(next); })`,
      ) as Promise<boolean>;
    const capture = async (view: Electron.WebContentsView) => {
      try {
        const image = await view.webContents.capturePage();
        const { width, height } = image.getSize();
        return { bitmap: image.toBitmap(), width, height };
      } catch (error) {
        return { failed: error instanceof Error ? error.message : String(error) };
      }
    };
    await framesDrawn(column);
    await framesDrawn(page);
    const columnShot = await capture(column);
    const pageShot = await capture(page);
    const near = (a: number, b: number) => Math.abs(a - b) <= 8;
    const middle =
      "failed" in pageShot
        ? []
        : (() => {
            const at =
              4 *
              (Math.floor(pageShot.height / 2) * pageShot.width + Math.floor(pageShot.width / 2));
            return [...pageShot.bitmap.subarray(at, at + 4)];
          })();
    const [first = 0, second = 0, third = 0] = middle;
    const colours = new Set<number>();
    if (!("failed" in columnShot)) {
      for (let index = 0; index + 3 < columnShot.bitmap.length; index += 4 * 97) {
        colours.add(columnShot.bitmap.readUInt32LE(index));
      }
    }
    return {
      column: "failed" in columnShot ? `capture failed: ${columnShot.failed}` : colours.size > 1,
      page:
        "failed" in pageShot
          ? `capture failed: ${pageShot.failed}`
          : near(second, 0xaa) &&
            ((near(first, 0x22) && near(third, 0x66)) || (near(first, 0x66) && near(third, 0x22))),
      known:
        "failed" in pageShot
          ? `page capture after ${frames} frames failed: ${pageShot.failed}`
          : `page capture after ${frames} frames ${pageShot.width}x${pageShot.height}, middle ${middle.join(",")}`,
    };
  }, frames);

// What a failing test had reached, and what it knew by then: written with the app's log of ended
// child processes, such as the GPU process, so a failure in CI, a timeout too, says what it saw.
let step = "";
const known: Array<string> = [];
beforeEach(() => {
  step = "not named";
  known.length = 0;
});
afterEach((context) => {
  if (context.task.result?.state !== "fail") return;
  const gone = output
    .join("")
    .split("\n")
    .filter((line) => line.includes("child process gone"));
  process.stderr.write(
    `window-shown stopped at: ${step}\n${known.join("\n")}\nchild processes gone: ${gone.length === 0 ? "none" : gone.join(" | ")}\n`,
  );
});

// Opens the window from its shortcut and checks that both views show, visible and painted after
// two drawn frames; an unpainted view gets a second capture some 60 frames (a second) later.
const opensShown = async () => {
  step = "opening the window from its shortcut";
  known.push(`page when the window showed: ${await openFromShortcut()}`);
  step = "waiting for the page's address and both views to count themselves visible";
  const { known: state, ...seen } = await viewsState();
  known.push(`column ${JSON.stringify(seen.column)}, page ${JSON.stringify(seen.page)}`, ...state);
  step = "waiting for two frames drawn in each view";
  const painted = await paintedViews(2);
  known.push(painted.known);
  if (painted.column !== true || painted.page !== true) {
    step = "waiting for 60 more frames drawn in each view, for a second capture";
    known.push((await paintedViews(60)).known);
    step = "comparing what the views painted";
  }
  assert.deepStrictEqual(
    {
      column: { ...seen.column, painted: painted.column },
      page: { ...seen.page, painted: painted.page },
    },
    {
      column: { shown: true, visibility: "visible", painted: true },
      page: { shown: true, address: remoteAddress, visibility: "visible", painted: true },
    },
  );
};

describe("Lazurio App GEN4's window shown after a start with --hidden", () => {
  it("shows no window at first", async () => {
    const visible = await app.evaluate(({ BaseWindow }) =>
      BaseWindow.getAllWindows().map((window) => window.isVisible()),
    );
    assert.deepStrictEqual(visible, [false]);
  });

  it("shows its page and column, visible and painted, once its shortcut opens it", async () => {
    await opensShown();
  });

  it("shows them again after its X hid the window", async () => {
    const hidden = await app.evaluate(({ BaseWindow }) => {
      const window = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
      if (window === undefined) throw new Error("no main window");
      const done = new Promise<boolean>((resolve) => {
        window.once("hide", () => resolve(window.isVisible()));
      });
      window.close();
      return done;
    });
    assert.isFalse(hidden);
    await opensShown();
  });

  // The Agent Desktop window waits only for the main window's first show. After the system hid a
  // window that had shown, nothing shows it again, so waiting would never open it.
  it("opens the Agent Desktop window from a second start after the shown window was hidden", async () => {
    const hidden = await app.evaluate(({ BaseWindow }) => {
      const window = BaseWindow.getAllWindows().find((each) => each.getParentWindow() === null);
      if (window === undefined) throw new Error("no main window");
      const done = new Promise<boolean>((resolve) => {
        window.once("hide", () => resolve(window.isVisible()));
      });
      window.hide();
      return done;
    });
    assert.isFalse(hidden);
    await app.evaluate(({ app: electronApp }) => {
      electronApp.emit(
        "second-instance",
        {},
        [process.execPath, "--show-agent-desktop"],
        process.cwd(),
        {},
      );
    });
    await localPage(app, "view=agent-desktop");
    const panels = await app.evaluate(
      ({ BaseWindow }) =>
        BaseWindow.getAllWindows().filter((each) => each.getParentWindow() !== null).length,
    );
    assert.strictEqual(panels, 1);
  });
});
