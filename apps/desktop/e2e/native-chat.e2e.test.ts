// End-to-end: proves Native Chat is completely inert when LAZURIO_APP_NATIVE_CHAT is off
// (default), and when enabled opens strictly inside isolated persist:lazurio-chat with only the
// narrow 5-channel window.lazurioChat preload, rendering all states across cs/en, light/dark,
// desktop/narrow viewports, and prefers-reduced-motion.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test checks userData and writes optional screenshots.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves app and screenshot paths.
import * as NodePath from "node:path";

import { afterAll, assert, describe, it } from "@effect/vitest";
import { _electron, type ElectronApplication } from "playwright-core";

import { columnPage, localPage } from "./local-page.ts";
import { removeUserData, temporaryUserData } from "./user-data.ts";

const FIXTURE_STATES = [
  "empty",
  "pairing",
  "connected",
  "re-pairing",
  "outage",
  "needs-sign-in-scope",
  "needs-sign-in-signed-out",
  "refused",
  "worst",
  "unavailable",
] as const;

const createdApps: Array<ElectronApplication> = [];
const createdDirs: Array<string> = [];

afterAll(async () => {
  for (const app of createdApps) {
    await app.close().catch(() => {});
  }
  for (const dir of createdDirs) {
    removeUserData(dir);
  }
});

describe("Native Chat feature flag and isolated window (E2E)", () => {
  it("leaves partitions, preload, IPC, and startup completely unchanged when LAZURIO_APP_NATIVE_CHAT is off", async () => {
    const userData = temporaryUserData();
    createdDirs.push(userData);
    const env = { ...process.env };
    delete env["LAZURIO_APP_NATIVE_CHAT"];
    delete env["ELECTRON_RUN_AS_NODE"];
    const app = await _electron.launch({
      args: [NodePath.resolve(import.meta.dirname, ".."), "--show-native-chat"],
      chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
      env: { ...env, LAZURIO_APP_E2E: "true", LAZURIO_APP_E2E_USER_DATA: userData },
    });
    createdApps.push(app);
    const column = await columnPage(app);

    // Main shell preload never exposes window.lazurioChat.
    const hasChatBridge = await column.evaluate(() => "lazurioChat" in window);
    assert.isFalse(hasChatBridge);

    // No native-chat webContents, zero lazurio:chat-* IPC handlers, no Chat menu item, and no partition.
    const mainCheck = await app.evaluate(({ ipcMain, Menu, webContents }) => {
      const urls = webContents.getAllWebContents().map((wc) => wc.getURL());
      const handlers = [
        ...((
          ipcMain as unknown as { readonly _invokeHandlers?: ReadonlyMap<string, unknown> }
        )._invokeHandlers?.keys() ?? []),
      ];
      const menuLabels: Array<string> = [];
      const walk = (items: ReadonlyArray<Electron.MenuItem>) => {
        for (const item of items) {
          if (item.label !== "") menuLabels.push(item.label);
          if (item.submenu !== undefined && item.submenu !== null) walk(item.submenu.items);
        }
      };
      const appMenu = Menu.getApplicationMenu();
      if (appMenu !== null) walk(appMenu.items);
      return {
        urls,
        hasNativeChatView: urls.some((url) => url.includes("view=native-chat")),
        chatHandlers: handlers.filter((channel) => channel.startsWith("lazurio:chat-")),
        chatMenuLabels: menuLabels.filter((label) => /chat/iu.test(label)),
      };
    });
    assert.isFalse(mainCheck.hasNativeChatView);
    assert.deepStrictEqual(mainCheck.chatHandlers, []);
    assert.deepStrictEqual(mainCheck.chatMenuLabels, []);

    const chatPartitionDir = NodePath.join(userData, "Partitions", "lazurio-chat");
    assert.isFalse(NodeFS.existsSync(chatPartitionDir));

    await app.close();
  });

  it("opens isolated persist:lazurio-chat view with only window.lazurioChat when LAZURIO_APP_NATIVE_CHAT=true, and renders all states cleanly", async () => {
    const userData = temporaryUserData();
    createdDirs.push(userData);
    const env = { ...process.env };
    delete env["ELECTRON_RUN_AS_NODE"];
    const app = await _electron.launch({
      args: [NodePath.resolve(import.meta.dirname, ".."), "--show-native-chat"],
      chromiumSandbox: process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true",
      env: {
        ...env,
        LAZURIO_APP_E2E: "true",
        LAZURIO_APP_E2E_USER_DATA: userData,
        LAZURIO_APP_NATIVE_CHAT: "true",
      },
    });
    createdApps.push(app);
    const column = await columnPage(app);
    await localPage(app, "view=native-chat");

    // Regular shell column still never sees window.lazurioChat.
    assert.isFalse(await column.evaluate(() => "lazurioChat" in window));

    // Verify partition isolation, preload isolation, exact 5 IPC handlers, and Chat menu item.
    const isolation = await app.evaluate(async ({ ipcMain, Menu, session, webContents }) => {
      const allContents = webContents.getAllWebContents();
      const chatContents = allContents.find((wc) => wc.getURL().includes("view=native-chat"));
      if (chatContents === undefined) throw new Error("no Native Chat view");
      const remoteSession = session.fromPartition("persist:lazurio-remote");
      const defaultSession = session.defaultSession;
      const chatSession = chatContents.session;
      const chatPath = chatSession.getStoragePath();
      const remotePath = remoteSession.getStoragePath();
      const defaultPath = defaultSession.getStoragePath();

      const nonChatInChatPartition = allContents
        .filter((wc) => wc !== chatContents)
        .some((wc) => wc.session === chatSession);

      const chatHandlers = [
        ...((
          ipcMain as unknown as { readonly _invokeHandlers?: ReadonlyMap<string, unknown> }
        )._invokeHandlers?.keys() ?? []),
      ]
        .filter((channel) => channel.startsWith("lazurio:chat-"))
        .sort();

      const menuLabels: Array<string> = [];
      const walk = (items: ReadonlyArray<Electron.MenuItem>) => {
        for (const item of items) {
          if (item.label !== "") menuLabels.push(item.label);
          if (item.submenu !== undefined && item.submenu !== null) walk(item.submenu.items);
        }
      };
      const appMenu = Menu.getApplicationMenu();
      if (appMenu !== null) walk(appMenu.items);

      const globals = (await chatContents.executeJavaScript(
        `(async () => {
          const hasLazurio = typeof window.lazurio !== "undefined";
          const hasLazurioChat = typeof window.lazurioChat === "object" && window.lazurioChat !== null;
          const chatKeys = hasLazurioChat ? Object.keys(window.lazurioChat).sort() : [];
          const initial = hasLazurioChat ? await window.lazurioChat.getState() : null;
          return { hasLazurio, hasLazurioChat, chatKeys, initial };
        })()`,
      )) as {
        hasLazurio: boolean;
        hasLazurioChat: boolean;
        chatKeys: Array<string>;
        initial: unknown;
      };

      return {
        distinctFromRemote: chatSession !== remoteSession && chatPath !== remotePath,
        distinctFromDefault: chatSession !== defaultSession && chatPath !== defaultPath,
        chatPathEndsWithChat:
          typeof chatPath === "string" && chatPath.replaceAll("\\", "/").endsWith("/lazurio-chat"),
        nonChatInChatPartition,
        chatHandlers,
        hasChatMenuItem: menuLabels.some((label) => /chat/iu.test(label)),
        globals,
      };
    });

    assert.isTrue(isolation.distinctFromRemote);
    assert.isTrue(isolation.distinctFromDefault);
    assert.isTrue(isolation.chatPathEndsWithChat);
    assert.isFalse(isolation.nonChatInChatPartition);
    assert.deepStrictEqual(isolation.chatHandlers, [
      "lazurio:chat-connect",
      "lazurio:chat-disconnect",
      "lazurio:chat-send-message",
      "lazurio:chat-state",
      "lazurio:chat-subscribe-thread",
    ]);
    assert.isTrue(isolation.hasChatMenuItem);
    assert.isFalse(isolation.globals.hasLazurio);
    assert.isTrue(isolation.globals.hasLazurioChat);
    assert.deepStrictEqual(isolation.globals.chatKeys, [
      "connect",
      "disconnect",
      "getState",
      "sendMessage",
      "subscribeThread",
    ]);
    assert.deepStrictEqual(isolation.globals.initial, []);

    // Live IPC behavioral test: rejected connect preserves form drafts and surfaces the card;
    // clicking Remove on that signed-out card removes it from both the DOM and listSnapshots.
    const liveBehavior = await app.evaluate(async ({ webContents }) => {
      const contents = webContents
        .getAllWebContents()
        .find((wc) => wc.getURL().includes("view=native-chat"));
      if (contents === undefined) throw new Error("no Native Chat view");
      return (await contents.executeJavaScript(
        `(async () => {
          const setVal = (el, val) => {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
            setter.call(el, val);
            el.dispatchEvent(new Event("input", { bubbles: true }));
          };
          const waitFor = async (fn, ms = 3000) => {
            const start = performance.now();
            while (performance.now() - start < ms) {
              const res = fn();
              if (res) return res;
              await new Promise((r) => setTimeout(r, 25));
            }
            throw new Error("timed out waiting for DOM state");
          };
          const envInput = document.querySelector('[data-testid="native-chat-env-input"]');
          const originInput = document.querySelector('[data-testid="native-chat-origin-input"]');
          setVal(envInput, "env-draft-01");
          setVal(originInput, "https://t3code.env-draft-01.example.lazurio.io");
          await waitFor(() => !document.querySelector('[data-testid="native-chat-connect-submit"]').disabled);
          document.querySelector('[data-testid="native-chat-connect-submit"]').click();

          await waitFor(() => document.querySelector('[data-environment-id="env-draft-01"]') !== null);
          const afterReject = {
            envDraft: envInput.value,
            originDraft: originInput.value,
            hasAlert: document.querySelector('[role="alert"]') !== null,
            phase: document.querySelector('[data-environment-id="env-draft-01"]')?.getAttribute("data-phase"),
          };

          const removeBtn = document.querySelector('[data-testid="native-chat-disconnect-env-draft-01"]');
          removeBtn.click();
          await waitFor(() => document.querySelector('[data-testid="native-chat-empty"]') !== null);
          const snapshotsAfterRemove = await window.lazurioChat.getState();
          return {
            afterReject,
            cardStillPresent: document.querySelector('[data-environment-id="env-draft-01"]') !== null,
            snapshotsAfterRemove,
          };
        })()`,
      )) as {
        afterReject: {
          envDraft: string;
          originDraft: string;
          hasAlert: boolean;
          phase: string | null;
        };
        cardStillPresent: boolean;
        snapshotsAfterRemove: ReadonlyArray<unknown>;
      };
    });
    assert.strictEqual(liveBehavior.afterReject.envDraft, "env-draft-01");
    assert.strictEqual(
      liveBehavior.afterReject.originDraft,
      "https://t3code.env-draft-01.example.lazurio.io",
    );
    assert.isTrue(liveBehavior.afterReject.hasAlert);
    assert.strictEqual(liveBehavior.afterReject.phase, "needs-sign-in");
    assert.isFalse(liveBehavior.cardStillPresent);
    assert.deepStrictEqual(liveBehavior.snapshotsAfterRemove, []);

    // Interactive NativeChatWindow rejection/removal test: rejected subscribeThread & sendMessage
    // preserve drafts and keep thread-1 selected; failed wipe retains warning card; clean wipe removes it.
    const interactiveBehavior = await app.evaluate(async ({ webContents }) => {
      const contents = webContents
        .getAllWebContents()
        .find((wc) => wc.getURL().includes("view=native-chat"));
      if (contents === undefined) throw new Error("no Native Chat view");
      await contents.loadURL(
        "lazurio-app://shell/index.html?view=native-chat-fixtures&state=interactive-reject&lang=en",
      );
      return (await contents.executeJavaScript(
        `(async () => {
          const setVal = (el, val) => {
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
            setter.call(el, val);
            el.dispatchEvent(new Event("input", { bubbles: true }));
          };
          const waitFor = async (fn, label, ms = 3000) => {
            const start = performance.now();
            while (performance.now() - start < ms) {
              const res = fn();
              if (res) return res;
              await new Promise((r) => setTimeout(r, 25));
            }
            throw new Error("timed out waiting for: " + label + " (html=" + document.body.innerHTML.slice(0, 200) + ")");
          };
          await waitFor(() => document.querySelector('[data-environment-id="env-interactive-01"]') !== null, "card-loaded");

          // 1. Rejected subscribeThread preserves thread input and keeps thread-1 selected.
          const threadInput = document.querySelector('[data-testid="native-chat-thread-input-env-interactive-01"]');
          setVal(threadInput, "thread-failed");
          const subBtn = document.querySelector('[data-testid="native-chat-subscribe-env-interactive-01"]');
          await waitFor(() => !subBtn.disabled, "subBtn-enabled");
          subBtn.click();
          await waitFor(
            () => (document.querySelector('[role="alert"]')?.textContent ?? "").includes("outage-subscribe") && !subBtn.disabled,
            "subBtn-alert",
          );
          const threadDraftAfterReject = threadInput.value;
          const selectedChipAfterReject = document.querySelector('[aria-pressed="true"]')?.textContent ?? null;

          // 2. Rejected sendMessage preserves message draft.
          const msgInput = document.querySelector('[data-testid="native-chat-message-input-env-interactive-01"]');
          setVal(msgInput, "unsent draft during outage");
          const sendBtn = document.querySelector('[data-testid="native-chat-send-env-interactive-01"]');
          await waitFor(() => !sendBtn.disabled, "sendBtn-enabled");
          sendBtn.click();
          await waitFor(
            () => (document.querySelector('[role="alert"]')?.textContent ?? "").includes("outage-send") && !sendBtn.disabled,
            "sendBtn-alert",
          );
          const msgDraftAfterReject = msgInput.value;

          // 3. First disconnect fails with wipe-failed -> card remains with visible wipe-failed warning.
          const discBtn = document.querySelector('[data-testid="native-chat-disconnect-env-interactive-01"]');
          await waitFor(() => !discBtn.disabled, "discBtn-enabled-1");
          discBtn.click();
          await waitFor(() => document.querySelector('[data-testid="native-chat-wipe-failed-env-interactive-01"]') !== null, "wipe-failed");
          const wipeWarningVisible = document.querySelector('[data-testid="native-chat-wipe-failed-env-interactive-01"]') !== null;
          const cardPresentOnWipeFail = document.querySelector('[data-environment-id="env-interactive-01"]') !== null;
          const buttonTextAfterWipeFail = document.querySelector('[data-testid="native-chat-disconnect-env-interactive-01"]')?.textContent ?? null;

          // 4. Second disconnect succeeds -> card is removed and empty state shows.
          const removeBtn = document.querySelector('[data-testid="native-chat-disconnect-env-interactive-01"]');
          await waitFor(() => !removeBtn.disabled, "removeBtn-enabled-2");
          removeBtn.click();
          await waitFor(() => document.querySelector('[data-testid="native-chat-empty"]') !== null, "empty-after-remove");
          const cardPresentAfterCleanRemove = document.querySelector('[data-environment-id="env-interactive-01"]') !== null;

          return {
            threadDraftAfterReject,
            selectedChipAfterReject,
            msgDraftAfterReject,
            wipeWarningVisible,
            cardPresentOnWipeFail,
            buttonTextAfterWipeFail,
            cardPresentAfterCleanRemove,
          };
        })()`,
      )) as {
        threadDraftAfterReject: string;
        selectedChipAfterReject: string | null;
        msgDraftAfterReject: string;
        wipeWarningVisible: boolean;
        cardPresentOnWipeFail: boolean;
        buttonTextAfterWipeFail: string | null;
        cardPresentAfterCleanRemove: boolean;
      };
    });
    assert.strictEqual(interactiveBehavior.threadDraftAfterReject, "thread-failed");
    assert.strictEqual(interactiveBehavior.selectedChipAfterReject, "thread-1");
    assert.strictEqual(interactiveBehavior.msgDraftAfterReject, "unsent draft during outage");
    assert.isTrue(interactiveBehavior.wipeWarningVisible);
    assert.isTrue(interactiveBehavior.cardPresentOnWipeFail);
    assert.strictEqual(interactiveBehavior.buttonTextAfterWipeFail, "Remove");
    assert.isFalse(interactiveBehavior.cardPresentAfterCleanRemove);

    // Verify all fixture states across cs/en, light/dark, desktop (1280) & narrow (390), and reduced motion.
    const shotsDir = process.env["LAZURIO_APP_E2E_SCREENSHOTS"];
    if (shotsDir !== undefined) NodeFS.mkdirSync(shotsDir, { recursive: true });

    const renderFixture = (
      state: string,
      lang: "cs" | "en",
      theme: "light" | "dark",
      width: number,
      reducedMotion: boolean,
    ) =>
      app.evaluate(
        async ({ BaseWindow, webContents }, params) => {
          const contents = webContents
            .getAllWebContents()
            .find((wc) => wc.getURL().includes("view=native-chat"));
          if (contents === undefined) throw new Error("no Native Chat view");
          const win = BaseWindow.getAllWindows().find((candidate) =>
            candidate.contentView.children.some(
              (child) => "webContents" in child && child.webContents === contents,
            ),
          );
          if (win !== undefined) {
            win.setContentSize(params.width, 760);
          }
          if (!contents.debugger.isAttached()) contents.debugger.attach();
          await contents.debugger.sendCommand("Emulation.setEmulatedMedia", {
            features: [
              { name: "prefers-color-scheme", value: params.dark ? "dark" : "light" },
              {
                name: "prefers-reduced-motion",
                value: params.reducedMotion ? "reduce" : "no-preference",
              },
            ],
          });
          await contents.loadURL(`lazurio-app://shell/index.html?${params.query}`);
          const check = (await contents.executeJavaScript(
            `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
              const root = document.querySelector("[data-native-chat-state]");
              const stateAttr = root?.getAttribute("data-native-chat-state") ?? null;
              const overflow = document.documentElement.scrollWidth > window.innerWidth;
              const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
              resolve({ stateAttr, overflow, reduced, innerWidth: window.innerWidth, scrollWidth: document.documentElement.scrollWidth });
            })))`,
          )) as {
            stateAttr: string | null;
            overflow: boolean;
            reduced: boolean;
            innerWidth: number;
            scrollWidth: number;
          };
          const png = params.capture
            ? (await contents.capturePage()).toPNG().toString("base64")
            : "";
          return { ...check, png };
        },
        {
          query: new URLSearchParams({
            view: "native-chat-fixtures",
            state,
            lang,
          }).toString(),
          dark: theme === "dark",
          width,
          reducedMotion,
          capture: shotsDir !== undefined,
        },
      );

    for (const lang of ["cs", "en"] as const) {
      for (const theme of ["light", "dark"] as const) {
        for (const state of FIXTURE_STATES) {
          const result = await renderFixture(state, lang, theme, 520, false);
          assert.strictEqual(result.stateAttr, state, `state ${state} (${lang}, ${theme})`);
          assert.isFalse(
            result.overflow,
            `horizontal overflow in ${state} (${lang}, ${theme}): ${result.scrollWidth} > ${result.innerWidth}`,
          );
          if (shotsDir !== undefined && result.png !== "") {
            NodeFS.writeFileSync(
              NodePath.join(shotsDir, `native-chat-${state}-${lang}-${theme}.png`),
              Buffer.from(result.png, "base64"),
            );
          }
        }
      }
    }

    // Explicitly verify narrow (390px) and wide (1280px) + prefers-reduced-motion: reduce on worst-case data.
    for (const width of [390, 1280] as const) {
      const result = await renderFixture("worst", "cs", "dark", width, true);
      assert.strictEqual(result.stateAttr, "worst");
      assert.isTrue(result.reduced);
      assert.isFalse(
        result.overflow,
        `horizontal overflow on worst-case cs dark at ${width}px: ${result.scrollWidth} > ${result.innerWidth}`,
      );
      if (shotsDir !== undefined && result.png !== "") {
        NodeFS.writeFileSync(
          NodePath.join(shotsDir, `native-chat-worst-cs-dark-${width}px-reduced.png`),
          Buffer.from(result.png, "base64"),
        );
      }
    }

    await app.close();
  });
});
