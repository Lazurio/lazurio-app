// End-to-end: the main window's tabs (#82, variant A). A page of Lazurio opens a module's app in
// a new tab of the window, with the session the person already has there: its STAGING in the
// Environment (`<module>.<environment>.<organization>.lazurio.io`) and its Application, PROD
// (`<module>.<organization>.lazurio.app`), as the Launchpad opens them (`target="_blank"`, or an
// empty `window.open` that it then navigates). A local HTTPS server plays the sites; the launch's
// switches --host-resolver-rules and --ignore-certificate-errors are this test's, not the app's.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test reads the files the app downloaded.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The server's request and response types.
import type * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTPS server plays the sites.
import * as NodeHttps from "node:https";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app on disk.
import * as NodePath from "node:path";

import { afterAll, assert, beforeAll, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@lazurio/app-shared/HostProcess";
import * as Effect from "effect/Effect";
import { _electron, type ElectronApplication } from "playwright-core";

import { selfSigned } from "./certificate.ts";
import { columnPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const LAUNCHPAD = "https://launchpad.env.example.lazurio.io/";
const STAGING = "https://notes.env.example.lazurio.io/";
const PROD = "https://notes.example.lazurio.app/";
// A module named like a property of every object (review of #96).
const CONSTRUCTOR = "https://constructor.env.example.lazurio.io/";
// A module whose name resolves nowhere, so its page fails.
const BROKEN = "https://broken.env.example.lazurio.io/";
const HOSTS = [
  "launchpad.env.example.lazurio.io",
  "notes.env.example.lazurio.io",
  "notes.example.lazurio.app",
  "constructor.env.example.lazurio.io",
];
const COOKIE = "__Secure-lazurio-workspace=e2e";
// A file name longer than the strip has room for.
const LONG = `${"quarterly-report-of-the-environment-".repeat(3)}final.md`;

let server: NodeHttps.Server;
let userData: string;
// Where the app puts a download in this test, without the Save dialog (LAZURIO_APP_E2E_DOWNLOADS).
let downloads: string;
let app: ElectronApplication;
const output: Array<string> = [];
// Every request the sites served, as "host/path cookie".
const requests: Array<string> = [];

const serve = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
  request.resume();
  const host = request.headers.host ?? "";
  const path = new URL(request.url ?? "/", `https://${host}`).pathname;
  if (path === "/favicon.ico") {
    response.writeHead(404);
    response.end();
    return;
  }
  requests.push(`${host}${path} ${request.headers.cookie ?? "-"}`);
  // A file of the Launchpad's Files, which it answers as a download.
  if (host.startsWith("launchpad.") && path.startsWith("/files/")) {
    const name = path.slice("/files/".length);
    response.writeHead(200, {
      "content-type": "text/markdown; charset=utf-8",
      "content-disposition": `attachment; filename="${name}"`,
    });
    response.end(`# ${name}\n`);
    return;
  }
  if (host.startsWith("launchpad.")) {
    // The Environment's session, for every name of the Environment, as its gateway sets it.
    response.writeHead(200, {
      "content-type": "text/html",
      "set-cookie": `${COOKIE}; Domain=env.example.lazurio.io; Path=/; Secure; HttpOnly; SameSite=Lax`,
    });
    response.end(`<!doctype html><title>Launchpad</title>
<a id="prod" target="_blank" rel="noopener noreferrer" href="${PROD}">PROD</a>
<a id="staging" target="_blank" rel="noopener noreferrer" href="${STAGING}">STAGING</a>
<a id="foreign" target="_blank" rel="noopener noreferrer" href="https://example.com/">foreign</a>
<a id="file" target="_blank" rel="noopener noreferrer" href="${LAUNCHPAD}files/notes.md">notes.md</a>
<a id="same" href="${LAUNCHPAD}files/same.md">same.md</a>
<a id="long" target="_blank" rel="noopener noreferrer" href="${LAUNCHPAD}files/${LONG}">long</a>
<script>
  // The Launchpad's start of an app: a tab opened at the click, navigated once the app started.
  window.startThenOpen = (address) => {
    const tab = window.open("about:blank", "_blank");
    if (tab === null) return "null";
    tab.opener = null;
    tab.location.href = address;
    return "opened";
  };
</script>`);
    return;
  }
  response.writeHead(200, { "content-type": "text/html" });
  response.end(`<!doctype html><title>${host}</title><p>${host}</p>`);
};

beforeAll(async () => {
  const { cert, key } = selfSigned(HOSTS);
  server = NodeHttps.createServer({ cert, key }, serve);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  const rules = [
    ...HOSTS.map((host) => `MAP ${host} 127.0.0.1:${address.port}`),
    "MAP * ~NOTFOUND",
  ];
  userData = temporaryUserData();
  downloads = NodePath.join(userData, "downloads");
  NodeFS.mkdirSync(downloads, { recursive: true });
  app = await _electron.launch({
    args: [
      NodePath.resolve(import.meta.dirname, ".."),
      `--host-resolver-rules=${rules.join(", ")}`,
      "--ignore-certificate-errors",
    ],
    chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_REMOTE_URL: LAUNCHPAD,
      LAZURIO_APP_E2E_DOWNLOADS: downloads,
    },
  });
  app.process().stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  await app.firstWindow();
});

afterAll(async () => {
  await app?.close();
  removeUserData(userData);
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

// The main window's tabs as the window shows them: each remote view's address and whether it
// shows, in the window's order, and the strip's state.
interface Shown {
  readonly pages: ReadonlyArray<{ readonly url: string; readonly visible: boolean }>;
  readonly strip: {
    readonly titles: ReadonlyArray<string>;
    readonly active: number;
    readonly canClose: boolean;
  };
}

const shown = (): Promise<Shown> =>
  app.evaluate(async ({ BaseWindow }) => {
    const views = (BaseWindow.getAllWindows()[0]?.contentView.children ?? []).filter(
      (child): child is Electron.WebContentsView => "webContents" in child,
    );
    const pages = views
      .filter((view) => !view.webContents.getURL().startsWith("lazurio-app:"))
      .map((view) => ({ url: view.webContents.getURL(), visible: view.getVisible() }));
    const strip = views.find((view) => view.webContents.getURL().includes("view=tabs"));
    if (strip === undefined) throw new Error("no strip of tabs");
    // What the strip draws: each tab's name and which one is in front.
    const state = (await strip.webContents.executeJavaScript(`(() => {
      const tabs = [...document.querySelectorAll("[data-tab]")];
      return {
        titles: tabs.map((tab) => tab.querySelector(".tabs__title").textContent),
        active: tabs.findIndex((tab) => tab.classList.contains("is-active")),
        canClose: document.querySelector(".tabs__close") !== null,
      };
    })()`)) as Shown["strip"];
    return { pages, strip: state };
  });

// Runs the script in the front page of Lazurio, with a user's gesture as a click gives, and
// resolves once the window's next new tab has shown a page at the address, or once the app sent
// the address to the system's browser.
const openFromPage = (script: string, address: string) =>
  app.evaluate(
    async ({ app: electron, BaseWindow }, [code, expected]) => {
      const views = (BaseWindow.getAllWindows()[0]?.contentView.children ?? []).filter(
        (child): child is Electron.WebContentsView => "webContents" in child,
      );
      const front = views.find(
        (view) => view.getVisible() && view.webContents.getURL().startsWith("https://launchpad."),
      );
      if (front === undefined) throw new Error("no Launchpad in front");
      const created = new Promise<string>((resolve) => {
        electron.once("web-contents-created", (_event, contents) => {
          contents.on("did-navigate", (_navigation, url) => {
            if (url === expected) contents.once("did-stop-loading", () => resolve(url));
          });
        });
      });
      const result = String(await front.webContents.executeJavaScript(code, true));
      return { result, url: await created };
    },
    [script, address] as const,
  );

// Waits for the strip to have drawn the given number of tabs.
const stripHas = (count: number) =>
  app.evaluate(async ({ BaseWindow }, wanted) => {
    const strip = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
      .filter((child): child is Electron.WebContentsView => "webContents" in child)
      .find((view) => view.webContents.getURL().includes("view=tabs"));
    if (strip === undefined) throw new Error("no strip of tabs");
    await strip.webContents.executeJavaScript(`new Promise((resolve) => {
      const check = () => {
        if (document.querySelectorAll("[data-tab]").length === ${wanted}) return resolve(true);
        new MutationObserver((_records, observer) => {
          if (document.querySelectorAll("[data-tab]").length === ${wanted}) {
            observer.disconnect();
            resolve(true);
          }
        }).observe(document.body, { childList: true, subtree: true });
      };
      check();
    })`);
  }, count);

// Waits for the strip to draw the tabs' names in this order, with the tab at `active` in front.
const stripShows = (titles: ReadonlyArray<string>, active: number) =>
  app.evaluate(
    async ({ BaseWindow }, [wantedTitles, wantedActive]) => {
      const strip = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((view) => view.webContents.getURL().includes("view=tabs"));
      if (strip === undefined) throw new Error("no strip of tabs");
      await strip.webContents.executeJavaScript(`new Promise((resolve) => {
        const wanted = ${JSON.stringify(JSON.stringify([wantedTitles, wantedActive]))};
        const now = () => {
          const tabs = [...document.querySelectorAll("[data-tab]")];
          return JSON.stringify([
            tabs.map((tab) => tab.querySelector(".tabs__title").textContent),
            tabs.findIndex((tab) => tab.classList.contains("is-active")),
          ]);
        };
        if (now() === wanted) return resolve(true);
        new MutationObserver((_records, observer) => {
          if (now() !== wanted) return;
          observer.disconnect();
          resolve(true);
        }).observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
      })`);
    },
    [titles, active] as const,
  );

// The ids of the strip's tabs from left to right, with the middle of each in the strip's view and
// whether the strip has more tabs than fit.
const stripTabs = () =>
  app.evaluate(async ({ BaseWindow }) => {
    const strip = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
      .filter((child): child is Electron.WebContentsView => "webContents" in child)
      .find((view) => view.webContents.getURL().includes("view=tabs"));
    if (strip === undefined) throw new Error("no strip of tabs");
    return (await strip.webContents.executeJavaScript(`(() => {
      const element = document.querySelector(".tabs__strip");
      const box = element.getBoundingClientRect();
      return {
        tabs: [...document.querySelectorAll("[data-tab]")].map((tab) => {
          const { left, top, width, height } = tab.getBoundingClientRect();
          return { id: Number(tab.dataset.tab), x: Math.round(left + width / 2), y: Math.round(top + height / 2) };
        }),
        left: Math.round(box.left),
        right: Math.round(box.right),
        overflows: element.scrollWidth > element.clientWidth,
        dragging: element.dataset.dragging !== undefined,
      };
    })()`)) as {
      readonly tabs: ReadonlyArray<{ readonly id: number; readonly x: number; readonly y: number }>;
      readonly left: number;
      readonly right: number;
      readonly overflows: boolean;
      readonly dragging: boolean;
    };
  });

// Real mouse input to the strip, as a person gives it: a press, moves and a release.
type MouseStep = readonly ["mouseDown" | "mouseMove" | "mouseUp", number, number];
const mouseInStrip = (steps: ReadonlyArray<MouseStep>) =>
  app.evaluate(async ({ BaseWindow }, list) => {
    const strip = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
      .filter((child): child is Electron.WebContentsView => "webContents" in child)
      .find((view) => view.webContents.getURL().includes("view=tabs"));
    if (strip === undefined) throw new Error("no strip of tabs");
    let pressed = false;
    for (const [type, x, y] of list) {
      if (type === "mouseMove") {
        strip.webContents.sendInputEvent({
          type,
          x,
          y,
          modifiers: pressed ? ["leftbuttondown"] : [],
        });
      } else {
        strip.webContents.sendInputEvent({ type, x, y, button: "left", clickCount: 1 });
        pressed = type === "mouseDown";
      }
    }
  }, steps);

// Waits for the strip to have scrolled to its end ("end") or back to its start ("start").
const stripScrolled = (to: "start" | "end") =>
  app.evaluate(async ({ BaseWindow }, end) => {
    const strip = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
      .filter((child): child is Electron.WebContentsView => "webContents" in child)
      .find((view) => view.webContents.getURL().includes("view=tabs"));
    if (strip === undefined) throw new Error("no strip of tabs");
    await strip.webContents.executeJavaScript(`new Promise((resolve) => {
      const element = document.querySelector(".tabs__strip");
      const there = () =>
        ${JSON.stringify(end)} === "start"
          ? element.scrollLeft <= 0
          : element.scrollLeft >= element.scrollWidth - element.clientWidth - 1;
      const check = () => (there() ? resolve(true) : requestAnimationFrame(check));
      check();
    })`);
  }, to);

// Waits for the strip to show the tabs in this order of ids, and the one with `front` in front.
const stripOrder = (ids: ReadonlyArray<number>, front?: number) =>
  app.evaluate(
    async ({ BaseWindow }, [wanted, active]) => {
      const strip = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((view) => view.webContents.getURL().includes("view=tabs"));
      if (strip === undefined) throw new Error("no strip of tabs");
      await strip.webContents.executeJavaScript(`new Promise((resolve) => {
        const there = () => {
          const tabs = [...document.querySelectorAll("[data-tab]")];
          if (tabs.map((tab) => tab.dataset.tab).join() !== ${JSON.stringify(wanted.join())}) return false;
          const front = ${JSON.stringify(active ?? null)};
          return front === null || document.querySelector(".tabs__tab.is-active")?.dataset.tab === String(front);
        };
        if (there()) return resolve(true);
        new MutationObserver((_records, observer) => {
          if (!there()) return;
          observer.disconnect();
          resolve(true);
        }).observe(document.body, { childList: true, subtree: true, attributes: true });
      })`);
    },
    [ids, front] as const,
  );

// Sends a key to the front page, as a person types it there; the views catch the tabs' keys.
const press = (keyCode: string, modifiers: ReadonlyArray<"control" | "shift" | "meta">) =>
  app.evaluate(
    ({ BaseWindow }, [key, keys]) => {
      const front = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        // The page in front, or the app's page in its place while it cannot show.
        .find(
          (view) =>
            view.getVisible() &&
            (!view.webContents.getURL().startsWith("lazurio-app:") ||
              view.webContents.getURL().endsWith("#waiting")),
        );
      if (front === undefined) throw new Error("no page in front");
      front.webContents.sendInputEvent({ type: "keyDown", keyCode: key, modifiers: [...keys] });
    },
    [keyCode, modifiers] as const,
  );

// Resolves once the first tab, the column's neighbour, shows the window's first page.
const firstPageShown = () =>
  app.evaluate(async ({ BaseWindow }, launchpad) => {
    const window = BaseWindow.getAllWindows()[0];
    if (window === undefined) throw new Error("no main window");
    const remote = window.contentView.children[1] as Electron.WebContentsView | undefined;
    if (remote === undefined) throw new Error("no first tab");
    const contents = remote.webContents;
    while (contents.getURL() !== launchpad || contents.isLoading()) {
      await new Promise<void>((resolve) => contents.once("did-stop-loading", () => resolve()));
    }
  }, LAUNCHPAD);

// Runs a test with the key that goes with Ctrl on Windows and Linux, Cmd on a Mac
// (Tabs.tabKeyOf), read from HostProcess.Platform.
const withCommandKey = (body: (command: "control" | "meta") => Promise<void>) =>
  Effect.flatMap(HostProcess.Platform, (platform) =>
    Effect.promise(() => body(platform === "darwin" ? "meta" : "control")),
  );

// Clicks the link in the Launchpad in front, with a user's gesture as a click gives, and resolves
// with how the download the click starts ended (Electron's DownloadItem state).
const downloadFrom = (id: string) =>
  app.evaluate(async ({ BaseWindow, session }, linkId) => {
    const front = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
      .filter((child): child is Electron.WebContentsView => "webContents" in child)
      .find(
        (view) => view.getVisible() && view.webContents.getURL().startsWith("https://launchpad."),
      );
    if (front === undefined) throw new Error("no Launchpad in front");
    const ended = new Promise<string>((resolve) => {
      session.fromPartition("persist:lazurio-remote").once("will-download", (_event, item) => {
        item.once("done", (_done, state) => resolve(state));
      });
    });
    await front.webContents.executeJavaScript(
      `document.getElementById(${JSON.stringify(linkId)}).click()`,
      true,
    );
    return ended;
  }, id);

// The file a download left in the test's folder.
const downloadedText = (name: string) =>
  NodeFS.readFileSync(NodePath.join(downloads, name), "utf8");

// The strip's sentence about a download, once it says the given phase.
const stripNote = (phase: string) =>
  app.evaluate(async ({ BaseWindow }, wanted) => {
    const strip = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
      .filter((child): child is Electron.WebContentsView => "webContents" in child)
      .find((view) => view.webContents.getURL().includes("view=tabs"));
    if (strip === undefined) throw new Error("no strip of tabs");
    return (await strip.webContents.executeJavaScript(`new Promise((resolve) => {
      const read = () => {
        const note = document.querySelector(".tabs__note");
        return note !== null && note.dataset.download === ${JSON.stringify(wanted)}
          ? note.textContent
          : null;
      };
      const now = read();
      if (now !== null) return resolve(now);
      new MutationObserver((_records, observer) => {
        const text = read();
        if (text !== null) {
          observer.disconnect();
          resolve(text);
        }
      }).observe(document.body, { childList: true, subtree: true, attributes: true });
    })`)) as string;
  }, phase);

describe("Lazurio App GEN4's tabs", () => {
  it("starts with one tab, the window's first page, which cannot close", async () => {
    await firstPageShown();
    await stripHas(1);
    assert.deepStrictEqual(await shown(), {
      pages: [{ url: LAUNCHPAD, visible: true }],
      strip: { titles: ["Apps · env"], active: 0, canClose: false },
    });
  });

  it("opens a module's Application (PROD) from target=_blank in a new tab in front", async () => {
    const opened = await openFromPage(`document.getElementById("prod").click(); "clicked"`, PROD);
    assert.strictEqual(opened.url, PROD);
    await stripHas(2);
    assert.deepStrictEqual(await shown(), {
      pages: [
        { url: LAUNCHPAD, visible: false },
        { url: PROD, visible: true },
      ],
      strip: { titles: ["Apps · env", "notes · example"], active: 1, canClose: true },
    });
  });

  it.effect("opens a module's STAGING in a new tab with the Environment's session", () =>
    withCommandKey(async (command) => {
      await press("1", [command]);
      const opened = await openFromPage(
        `document.getElementById("staging").click(); "clicked"`,
        STAGING,
      );
      assert.strictEqual(opened.url, STAGING);
      assert.include(requests, `notes.env.example.lazurio.io/ ${COOKIE}`);
      await stripHas(3);
      const { pages, strip } = await shown();
      // Right after the tab in front, the Launchpad, and in front itself.
      assert.deepStrictEqual(
        pages.map((page) => page.url),
        [LAUNCHPAD, PROD, STAGING],
      );
      assert.deepStrictEqual(strip.titles, ["Apps · env", "notes · env", "notes · example"]);
      assert.strictEqual(strip.active, 1);
    }),
  );

  it.effect("gives the Launchpad's empty window.open a real tab that it then navigates", () =>
    withCommandKey(async (command) => {
      await press("1", [command]);
      const opened = await openFromPage(
        `window.startThenOpen(${JSON.stringify(STAGING)})`,
        STAGING,
      );
      assert.deepStrictEqual(opened, { result: "opened", url: STAGING });
      await stripHas(4);
    }),
  );

  it("keeps a new tab a page of Lazurio without any power, in the same session", async () => {
    const facts = await app.evaluate(async ({ BaseWindow, session }) => {
      const views = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .filter((view) => !view.webContents.getURL().startsWith("lazurio-app:"));
      const remote = session.fromPartition("persist:lazurio-remote");
      return Promise.all(
        views.map(async (view) => ({
          session: view.webContents.session === remote,
          // What the page itself can reach: no bridge, no Node, no Electron.
          page: (await view.webContents.executeJavaScript(
            `({ bridge: typeof window.lazurio, process: typeof process, require: typeof require })`,
          )) as unknown,
        })),
      );
    });
    assert.strictEqual(facts.length, 4);
    for (const fact of facts) {
      assert.deepStrictEqual(fact, {
        session: true,
        page: { bridge: "undefined", process: "undefined", require: "undefined" },
      });
    }
  });

  // The copy buttons of the Environment's onboarding call navigator.clipboard.writeText. A page of
  // Lazurio may write text to the clipboard right after a person's click in it, as in a browser; a
  // script's own call, even with a gesture, is refused, and reading the clipboard stays refused.
  it("lets a page of Lazurio write to the clipboard only after a click in it, never read it", async () => {
    await firstPageShown();
    const outcome = await app.evaluate(async ({ BaseWindow, clipboard }) => {
      const page = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((view) => view.webContents.getURL().startsWith("https://launchpad."));
      if (page === undefined) throw new Error("no Launchpad");
      const contents = page.webContents;
      const write = (gesture: boolean) =>
        contents.executeJavaScript(
          `navigator.clipboard.writeText("gh auth login --hostname github.com").then(
            () => "written", (error) => "refused " + error.name)`,
          gesture,
        ) as Promise<string>;
      await clipboard.writeText("before");
      // The page loaded anew, which no earlier click counts for, without a new entry in its history.
      await new Promise<void>((resolve) => {
        contents.once("did-stop-loading", () => resolve());
        contents.reload();
      });
      contents.focus();
      const withoutClick = await write(true);
      // A copy button as the onboarding has one, apart from the page's links, clicked by a person.
      const [x, y] = (await contents.executeJavaScript(
        `(() => {
          const button = document.createElement("button");
          button.textContent = "Copy";
          button.style.cssText = "position:fixed;right:20px;bottom:20px;width:120px;height:40px";
          button.addEventListener("click", () => {
            window.copied = navigator.clipboard.writeText("gh auth login --hostname github.com").then(
              () => "written", (error) => "refused " + error.name);
          });
          document.body.append(button);
          const box = button.getBoundingClientRect();
          return [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)];
        })()`,
      )) as [number, number];
      contents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
      contents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
      const afterClick = (await contents.executeJavaScript(
        `new Promise((resolve) => {
          const wait = () => (window.copied === undefined ? requestAnimationFrame(wait) : window.copied.then(resolve));
          wait();
        })`,
      )) as string;
      const read = (await contents.executeJavaScript(
        `navigator.clipboard.readText().then(() => "read", (error) => "refused " + error.name)`,
        true,
      )) as string;
      return { withoutClick, afterClick, read, clipboard: await clipboard.readText() };
    });
    assert.deepStrictEqual(outcome, {
      withoutClick: "refused NotAllowedError",
      afterClick: "written",
      read: "refused NotAllowedError",
      clipboard: "gh auth login --hostname github.com",
    });
  });

  // Electron shows no menu of its own on a right-click: the app builds a browser's menu for a page of
  // Lazurio. The test catches the built menu instead of a native popup, which it cannot click.
  it("opens a browser's menu on a right-click into a page's field, whose Copy copies from the page", async () => {
    await firstPageShown();
    const outcome = await app.evaluate(async ({ BaseWindow, Menu }) => {
      const page = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((view) => view.webContents.getURL().startsWith("https://launchpad."));
      if (page === undefined) throw new Error("no Launchpad");
      const contents = page.webContents;
      const shown = new Promise<Electron.Menu>((resolve) => {
        const popup = Menu.prototype.popup;
        Menu.prototype.popup = function (this: Electron.Menu) {
          Menu.prototype.popup = popup;
          resolve(this);
        };
      });
      contents.focus();
      const [x, y] = (await contents.executeJavaScript(
        `(() => {
          const field = document.createElement("input");
          field.value = "gh auth login";
          document.body.append(field);
          field.focus();
          field.select();
          const box = field.getBoundingClientRect();
          return [Math.round(box.x + 10), Math.round(box.y + box.height / 2)];
        })()`,
        true,
      )) as [number, number];
      contents.sendInputEvent({ type: "mouseDown", x, y, button: "right", clickCount: 1 });
      contents.sendInputEvent({ type: "mouseUp", x, y, button: "right", clickCount: 1 });
      const menu = await shown;
      const labels = menu.items.map((item) => (item.type === "separator" ? "-" : item.label));
      // Copy asks the page's own web contents to copy, as the Edit menu does.
      let copied = false;
      const copy = contents.copy.bind(contents);
      contents.copy = () => {
        copied = true;
        copy();
      };
      menu.items.find((item) => item.label === "Copy" || item.label === "Kopírovat")?.click();
      contents.copy = copy;
      return { labels, copied };
    });
    assert.include(
      [
        ["Cut", "Copy", "Paste", "-", "Select all"].join("|"),
        ["Vyjmout", "Kopírovat", "Vložit", "-", "Vybrat vše"].join("|"),
      ],
      outcome.labels.join("|"),
    );
    assert.isTrue(outcome.copied);
  });

  it.effect("sends a foreign site to the system's browser and opens no tab for it", () =>
    withCommandKey(async (command) => {
      await press("1", [command]);
      const before = output.join("").length;
      await app.evaluate(async ({ BaseWindow }) => {
        const front = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
          .filter((child): child is Electron.WebContentsView => "webContents" in child)
          .find((view) => view.getVisible() && view.webContents.getURL().startsWith("https://"));
        await front?.webContents.executeJavaScript(
          `document.getElementById("foreign").click()`,
          true,
        );
      });
      await new Promise<void>((resolve) => {
        const check = () => {
          if (!output.join("").slice(before).includes("system-browser https://example.com/"))
            return;
          app.process().stdout?.off("data", check);
          resolve();
        };
        app.process().stdout?.on("data", check);
        check();
      });
      assert.strictEqual((await shown()).pages.length, 4);
    }),
  );

  it("closes an empty tab whose page went to the system's browser", async () => {
    const before = output.join("").length;
    await app.evaluate(async ({ BaseWindow }) => {
      const front = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((view) => view.getVisible() && view.webContents.getURL().startsWith("https://"));
      await front?.webContents.executeJavaScript(
        `window.startThenOpen("https://example.com/")`,
        true,
      );
    });
    await new Promise<void>((resolve) => {
      const check = () => {
        if (!output.join("").slice(before).includes("system-browser https://example.com/")) return;
        app.process().stdout?.off("data", check);
        resolve();
      };
      app.process().stdout?.on("data", check);
      check();
    });
    await stripHas(4);
    assert.strictEqual((await shown()).pages.length, 4);
  });

  it.effect("switches with Ctrl+Tab and closes with Ctrl/Cmd+W", () =>
    withCommandKey(async (command) => {
      await press("1", [command]);
      await press("Tab", ["control"]);
      assert.strictEqual((await shown()).strip.active, 1);
      await press("Tab", ["control", "shift"]);
      assert.strictEqual((await shown()).strip.active, 0);
      await press("9", [command]);
      assert.strictEqual((await shown()).strip.active, 3);
      await press("W", [command]);
      await stripHas(3);
      const { pages, strip } = await shown();
      assert.strictEqual(pages.length, 3);
      // The left neighbour of a closed last tab comes to the front, and only its page shows.
      assert.strictEqual(strip.active, 2);
      assert.deepStrictEqual(
        pages.filter((page) => page.visible).map((page) => page.url),
        [STAGING],
      );
    }),
  );

  it.effect("opens the window's first page in a new tab with Ctrl/Cmd+T", () =>
    withCommandKey(async (command) => {
      const opened = app.evaluate(({ app: electron }, launchpad) => {
        return new Promise<string>((resolve) => {
          electron.once("web-contents-created", (_event, contents) => {
            contents.on("did-navigate", (_navigation, url) => {
              if (url === launchpad) contents.once("did-stop-loading", () => resolve(url));
            });
          });
        });
      }, LAUNCHPAD);
      await press("T", [command]);
      assert.strictEqual(await opened, LAUNCHPAD);
      await stripHas(4);
      const { strip } = await shown();
      assert.strictEqual(strip.active, 3);
      assert.strictEqual(strip.titles[3], "Apps · env");
    }),
  );

  it("switches and closes from the strip", async () => {
    await app.evaluate(async ({ BaseWindow }) => {
      const strip = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((view) => view.webContents.getURL().includes("view=tabs"));
      await strip?.webContents.executeJavaScript(
        `document.querySelectorAll("[data-tab] .tabs__main")[1].click()`,
        true,
      );
    });
    assert.strictEqual((await shown()).strip.active, 1);
    await app.evaluate(async ({ BaseWindow }) => {
      const strip = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((view) => view.webContents.getURL().includes("view=tabs"));
      await strip?.webContents.executeJavaScript(
        `document.querySelectorAll("[data-tab] .tabs__close")[1].click()`,
        true,
      );
    });
    await stripHas(3);
    assert.deepStrictEqual((await shown()).strip.titles, [
      "Apps · env",
      "notes · env",
      "Apps · env",
    ]);
  });

  it("moves a tab by dragging it along the strip, and the tab in front from the keyboard", async () => {
    const before = (await shown()).strip.titles;
    assert.strictEqual(before.length, 3);
    // A person's drag of the first tab past the last one, as real mouse input to the strip.
    await app.evaluate(async ({ BaseWindow }) => {
      const strip = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((view) => view.webContents.getURL().includes("view=tabs"));
      if (strip === undefined) throw new Error("no strip of tabs");
      const rects = (await strip.webContents.executeJavaScript(
        `[...document.querySelectorAll("[data-tab]")].map((tab) => {
          const { left, top, width, height } = tab.getBoundingClientRect();
          return { x: Math.round(left + width / 2), y: Math.round(top + height / 2) };
        })`,
      )) as ReadonlyArray<{ readonly x: number; readonly y: number }>;
      const first = rects[0];
      const last = rects.at(-1);
      if (first === undefined || last === undefined) throw new Error("no tabs in the strip");
      const contents = strip.webContents;
      contents.sendInputEvent({
        type: "mouseDown",
        x: first.x,
        y: first.y,
        button: "left",
        clickCount: 1,
      });
      for (let x = first.x; x <= last.x + 40; x += 20) {
        contents.sendInputEvent({
          type: "mouseMove",
          x,
          y: first.y,
          modifiers: ["leftbuttondown"],
        });
      }
      contents.sendInputEvent({
        type: "mouseUp",
        x: last.x + 40,
        y: first.y,
        button: "left",
        clickCount: 1,
      });
    });
    const dragged = [...before.slice(1), before[0] ?? ""];
    await stripShows(dragged, 2);
    // The dragged tab came to the front, as in a browser; Ctrl+Shift+PageUp moves it back.
    await press("PageUp", ["control", "shift"]);
    await press("PageUp", ["control", "shift"]);
    await stripShows(before, 0);
    // At the left end it stays.
    await press("PageUp", ["control", "shift"]);
    await press("PageDown", ["control", "shift"]);
    await stripShows([before[1] ?? "", before[0] ?? "", before[2] ?? ""], 1);
    await press("PageUp", ["control", "shift"]);
    await stripShows(before, 0);
  });

  it("ends a press let go off the tab before it became a drag, so the next drag moves its own tab", async () => {
    const { tabs } = await stripTabs();
    const [first, second, third] = tabs;
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("three tabs wanted");
    }
    // A press on the first tab that leaves it straight down, out of the strip, and is let go there.
    await mouseInStrip([
      ["mouseDown", first.x, first.y],
      ["mouseMove", first.x, first.y + 30],
      ["mouseMove", first.x + 1, first.y + 120],
      ["mouseUp", first.x + 1, first.y + 120],
    ]);
    // Then the second tab dragged past the third.
    const moves: Array<MouseStep> = [];
    for (let x = second.x; x <= third.x + 40; x += 20) moves.push(["mouseMove", x, second.y]);
    await mouseInStrip([
      ["mouseDown", second.x, second.y],
      ...moves,
      ["mouseUp", third.x + 40, second.y],
    ]);
    await stripOrder([first.id, third.id, second.id]);
    // And back, from the keyboard.
    await press("PageUp", ["control", "shift"]);
    await stripOrder([first.id, second.id, third.id]);
  });

  it.effect("scrolls a strip with more tabs than fit while a tab is dragged past its edge", () =>
    withCommandKey(async (command) => {
      const size = await app.evaluate(({ BaseWindow }) => {
        const window = BaseWindow.getAllWindows()[0];
        if (window === undefined) throw new Error("no main window");
        const [width, height] = window.getSize();
        window.setSize(480, height ?? 800);
        return { width: width ?? 1280, height: height ?? 800 };
      });
      const before = (await stripTabs()).tabs.map((tab) => tab.id);
      for (const count of [4, 5, 6]) {
        await press("t", [command]);
        await stripHas(count);
      }
      const strip = await stripTabs();
      assert.isTrue(strip.overflows, "the strip has more tabs than fit");
      const all = strip.tabs.map((tab) => tab.id);
      // The tab at the left end in front, so the strip shows it, dragged to the right edge and
      // held there while the strip scrolls.
      await press("1", [command]);
      await stripOrder(all, all[0]);
      const visible = await stripTabs();
      const start = visible.tabs[0];
      if (start === undefined) throw new Error("no tabs");
      const right: Array<MouseStep> = [["mouseDown", start.x, start.y]];
      for (let x = start.x; x <= visible.right - 4; x += 20) right.push(["mouseMove", x, start.y]);
      right.push(["mouseMove", visible.right - 2, start.y]);
      await mouseInStrip(right);
      await stripScrolled("end");
      await mouseInStrip([["mouseUp", visible.right - 2, start.y]]);
      await stripOrder([...all.slice(1), all[0] ?? 0]);
      // The same tab, now at the right end and in front, dragged back past the left edge.
      await stripOrder([...all.slice(1), all[0] ?? 0], all[0]);
      const moved = await stripTabs();
      const end = moved.tabs.at(-1);
      if (end === undefined) throw new Error("no tabs");
      const left: Array<MouseStep> = [["mouseDown", end.x, end.y]];
      for (let x = end.x; x >= moved.left + 4; x -= 20) left.push(["mouseMove", x, end.y]);
      left.push(["mouseMove", moved.left - 20, end.y]);
      await mouseInStrip(left);
      await stripScrolled("start");
      await mouseInStrip([["mouseUp", moved.left - 20, end.y]]);
      await stripOrder(all);
      assert.isFalse((await stripTabs()).dragging);
      // The window as before: without the three new tabs, at its size.
      for (const id of all.filter((tab) => !before.includes(tab))) {
        await app.evaluate(async ({ BaseWindow }, closing) => {
          const view = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
            .filter((child): child is Electron.WebContentsView => "webContents" in child)
            .find((candidate) => candidate.webContents.getURL().includes("view=tabs"));
          await view?.webContents.executeJavaScript(
            `document.querySelector('[data-tab="${closing}"] .tabs__close').click()`,
            true,
          );
        }, id);
      }
      await stripHas(3);
      await stripOrder(before);
      await app.evaluate(({ BaseWindow }, { width, height }) => {
        BaseWindow.getAllWindows()[0]?.setSize(width, height);
      }, size);
    }),
  );

  it.effect("names a module called constructor in the strip", () =>
    withCommandKey(async (command) => {
      await press("1", [command]);
      const opened = await openFromPage(
        `window.open(${JSON.stringify(CONSTRUCTOR)}, "_blank"); "opened"`,
        CONSTRUCTOR,
      );
      assert.strictEqual(opened.url, CONSTRUCTOR);
      await stripHas(4);
      assert.include((await shown()).strip.titles, "constructor · env");
    }),
  );

  it.effect("tells Copy status how the tab in front ended, after every switch", () =>
    withCommandKey(async (command) => {
      // The column's bridge reads the status that Copy status writes out.
      const column = await columnPage(app);
      const outcome = async () =>
        (await column.evaluate(() => window.lazurio.status())).page.outcome;
      await press("1", [command]);
      assert.strictEqual(await outcome(), "shown");
      // A tab whose page fails, in front.
      const failed = app.evaluate(({ app: electron }) => {
        return new Promise<void>((resolve) => {
          electron.once("web-contents-created", (_event, contents) => {
            contents.once("did-fail-load", () => setImmediate(resolve));
          });
        });
      });
      await app.evaluate(async ({ BaseWindow }, broken) => {
        const front = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
          .filter((child): child is Electron.WebContentsView => "webContents" in child)
          .find((view) => view.getVisible() && view.webContents.getURL().startsWith("https://"));
        await front?.webContents.executeJavaScript(
          `window.open(${JSON.stringify(broken)}); "opened"`,
          true,
        );
      }, BROKEN);
      await failed;
      await stripHas(5);
      // Wait for the failed tab's cover (#waiting) to finish loading and swap in before sending
      // keys, so press() cannot land mid-swap inside showFront() on macOS.
      const coverVisible = () =>
        app.evaluate(({ BaseWindow }) =>
          (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
            .filter((child): child is Electron.WebContentsView => "webContents" in child)
            .some((view) => view.getVisible() && view.webContents.getURL().endsWith("#waiting")),
        );
      await expect.poll(coverVisible, { timeout: 10_000 }).toBe(true);
      assert.strictEqual(await outcome(), "failed");
      await press("1", [command]);
      assert.strictEqual(await outcome(), "shown");
      await press("2", [command]);
      assert.strictEqual(await outcome(), "failed");
    }),
  );

  it("gives the window's first page the place of a last tab whose page closed itself", async () => {
    // Only the tab of the module called constructor stays, which a page opened.
    await app.evaluate(async ({ BaseWindow }) => {
      const strip = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((view) => view.webContents.getURL().includes("view=tabs"));
      await strip?.webContents.executeJavaScript(`(async () => {
        const state = await window.lazurio.tabs.getState();
        const keep = state.tabs.find((tab) => tab.title.module === "constructor");
        for (const tab of state.tabs) {
          if (tab !== keep) await window.lazurio.tabs.command({ _tag: "Close", id: tab.id });
        }
      })()`);
    });
    await stripHas(1);
    assert.deepStrictEqual((await shown()).strip.titles, ["constructor · env"]);
    const replaced = app.evaluate(({ app: electron }, launchpad) => {
      return new Promise<string>((resolve) => {
        electron.once("web-contents-created", (_event, contents) => {
          contents.on("did-navigate", (_navigation, url) => {
            if (url === launchpad) contents.once("did-stop-loading", () => resolve(url));
          });
        });
      });
    }, LAUNCHPAD);
    await app.evaluate(async ({ BaseWindow }) => {
      const front = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((view) => view.getVisible() && view.webContents.getURL().startsWith("https://"));
      // The page closes after this answers, so the call itself returns.
      await front?.webContents.executeJavaScript(
        "setTimeout(() => window.close()); 'closing'",
        true,
      );
    });
    assert.strictEqual(await replaced, LAUNCHPAD);
    await stripHas(1);
    assert.deepStrictEqual(await shown(), {
      pages: [{ url: LAUNCHPAD, visible: true }],
      strip: { titles: ["Apps · env"], active: 0, canClose: false },
    });
  });
  it.effect("closes the empty tab a link opened for a download, and says where the file went", () =>
    withCommandKey(async (command) => {
      await press("1", [command]);
      const before = (await shown()).strip.titles.length;
      assert.strictEqual(await downloadFrom("file"), "completed");
      assert.strictEqual(downloadedText("notes.md"), "# notes.md\n");
      await stripHas(before);
      const { pages } = await shown();
      assert.deepStrictEqual(
        pages.filter((page) => page.visible).map((page) => page.url),
        [LAUNCHPAD],
      );
      assert.match(await stripNote("saved"), /downloads.*notes\.md/u);
      assert.include(requests, `launchpad.env.example.lazurio.io/files/notes.md ${COOKIE}`);
      assert.isTrue(output.some((line) => line.includes("emptyTab: true")));
      assert.isFalse(output.some((line) => line.includes("notes.md")));
    }),
  );

  it("keeps the tab a link in the same tab downloaded from", async () => {
    const before = (await shown()).strip.titles.length;
    assert.strictEqual(await downloadFrom("same"), "completed");
    assert.strictEqual(downloadedText("same.md"), "# same.md\n");
    await stripNote("saved");
    const { pages, strip } = await shown();
    assert.strictEqual(strip.titles.length, before);
    assert.deepStrictEqual(
      pages.filter((page) => page.visible).map((page) => page.url),
      [LAUNCHPAD],
    );
  });
  it("keeps the folder in view for a long name in a narrow window, and shows the file in its folder", async () => {
    const size = await app.evaluate(({ BaseWindow }) => {
      const window = BaseWindow.getAllWindows()[0];
      if (window === undefined) throw new Error("no window");
      const [width, height] = window.getSize();
      window.setSize(720, height ?? 800);
      return { width: width ?? 1280, height: height ?? 800 };
    });
    assert.strictEqual(await downloadFrom("long"), "completed");
    assert.strictEqual(downloadedText(LONG), `# ${LONG}\n`);
    const note = await app.evaluate(async ({ BaseWindow }) => {
      const strip = (BaseWindow.getAllWindows()[0]?.contentView.children ?? [])
        .filter((child): child is Electron.WebContentsView => "webContents" in child)
        .find((view) => view.webContents.getURL().includes("view=tabs"));
      if (strip === undefined) throw new Error("no strip of tabs");
      return (await strip.webContents.executeJavaScript(`(() => {
        const text = document.querySelector(".tabs__note-text");
        const cut = text.scrollWidth > text.clientWidth;
        const sentence = text.textContent;
        text.click();
        return { text: sentence, cut };
      })()`)) as { text: string; cut: boolean };
    });
    await app.evaluate(({ BaseWindow }, { width, height }) => {
      BaseWindow.getAllWindows()[0]?.setSize(width, height);
    }, size);
    assert.isTrue(note.cut, "the sentence is longer than the strip has room for");
    // Its button shows the file in its folder, where the whole name is.
    await expect
      .poll(() => output.some((line) => line.includes(`lazurio-app-e2e reveal ${LONG}`)))
      .toBe(true);
    assert.match(note.text, /^\S+ to downloads: |^Sta\S+ do složky downloads: /u);
    assert.isTrue(note.text.endsWith(LONG));
  });
});
