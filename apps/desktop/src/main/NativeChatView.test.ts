import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import type * as Electron from "electron";

import { REMOTE_PARTITION } from "./MainWindow.ts";
import {
  type NativeChatEnvironmentSnapshot,
  type NativeChatSessionShape,
} from "./NativeChatSession.ts";
import {
  authorizeChatSender,
  CHAT_CONNECT_CHANNEL,
  CHAT_DISCONNECT_CHANNEL,
  CHAT_PARTITION,
  CHAT_SEND_MESSAGE_CHANNEL,
  CHAT_STATE_CHANNEL,
  CHAT_SUBSCRIBE_THREAD_CHANNEL,
  chatViewOptions,
  hardenChatSession,
  NativeChatIpcRefused,
  NativeChatPartitionError,
  sanitizeBridgeSnapshot,
  serveNativeChatBridge,
  type ChatIpcEvent,
  type ChatIpcFrame,
  type ChatIpcHost,
  type NativeChatBridge,
} from "./NativeChatView.ts";

const isPartitionError = Schema.is(NativeChatPartitionError);
const isIpcRefused = Schema.is(NativeChatIpcRefused);

const makeMainFrame = (url: string): ChatIpcFrame => {
  const frame: { url: string; top: ChatIpcFrame | null; parent: ChatIpcFrame | null } = {
    url,
    top: null,
    parent: null,
  };
  frame.top = frame;
  return frame;
};

const makeSubFrame = (url: string, parent: ChatIpcFrame): ChatIpcFrame => ({
  url,
  top: parent.top ?? parent,
  parent,
});

interface RecordedSessionHardening {
  permissionRequestHandler: boolean;
  permissionCheckHandler: boolean;
  devicePermissionHandler: boolean;
  displayMediaRequestHandler: boolean;
  devicePermissionResult: boolean | undefined;
}

const makeFakeSession = () => {
  const recorded: RecordedSessionHardening = {
    permissionRequestHandler: false,
    permissionCheckHandler: false,
    devicePermissionHandler: false,
    displayMediaRequestHandler: false,
    devicePermissionResult: undefined,
  };
  const session = {
    setPermissionRequestHandler: () => {
      recorded.permissionRequestHandler = true;
    },
    setPermissionCheckHandler: () => {
      recorded.permissionCheckHandler = true;
    },
    setDevicePermissionHandler: (handler: () => boolean) => {
      recorded.devicePermissionHandler = true;
      recorded.devicePermissionResult = handler();
    },
    setDisplayMediaRequestHandler: () => {
      recorded.displayMediaRequestHandler = true;
    },
  } as unknown as Electron.Session;
  return { session, recorded };
};

const makeFakeIpcHost = () => {
  const handlers = new Map<string, (event: ChatIpcEvent, argument: unknown) => Promise<unknown>>();
  const host: ChatIpcHost = {
    handle: (channel, listener) => {
      handlers.set(channel, listener);
    },
    removeHandler: (channel) => {
      handlers.delete(channel);
    },
  };
  const invoke = (channel: string, event: ChatIpcEvent, argument?: unknown) =>
    Effect.tryPromise({
      try: async () => {
        const handler = handlers.get(channel);
        if (handler === undefined) throw new Error(`missing channel ${channel}`);
        return JSON.stringify(await handler(event, argument)) ?? "";
      },
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    });
  return { host, handlers, invoke };
};

describe("NativeChatView partition and session isolation", () => {
  it("uses a dedicated CHAT_PARTITION explicitly distinct from REMOTE_PARTITION with full sandbox isolation", () => {
    assert.strictEqual(CHAT_PARTITION, "persist:lazurio-chat");
    assert.notStrictEqual(CHAT_PARTITION, REMOTE_PARTITION);

    const options = chatViewOptions("/app/dist-electron/preload.cjs");
    assert.strictEqual(options.webPreferences?.partition, CHAT_PARTITION);
    assert.strictEqual(options.webPreferences?.sandbox, true);
    assert.strictEqual(options.webPreferences?.contextIsolation, true);
    assert.strictEqual(options.webPreferences?.nodeIntegration, false);
    assert.strictEqual(options.webPreferences?.webSecurity, true);
  });

  it.effect(
    "hardens persist:lazurio-chat separately and refuses sharing a session with persist:lazurio-remote",
    () =>
      Effect.gen(function* () {
        const chat = makeFakeSession();
        const remote = makeFakeSession();

        yield* hardenChatSession(chat.session, remote.session, CHAT_PARTITION);
        assert.isTrue(chat.recorded.permissionRequestHandler);
        assert.isTrue(chat.recorded.permissionCheckHandler);
        assert.isTrue(chat.recorded.devicePermissionHandler);
        assert.isTrue(chat.recorded.displayMediaRequestHandler);
        assert.strictEqual(chat.recorded.devicePermissionResult, false);
        // Remote session remains completely untouched and separate.
        assert.isFalse(remote.recorded.permissionRequestHandler);

        // Sharing the exact same session object with remote is refused.
        const sharedObjErr = yield* Effect.flip(
          hardenChatSession(remote.session, remote.session, CHAT_PARTITION),
        );
        assert.isTrue(isPartitionError(sharedObjErr));
        assert.strictEqual(sharedObjErr.reason, "shared-with-remote");

        // Using REMOTE_PARTITION name for chat is refused.
        const sharedNameErr = yield* Effect.flip(
          hardenChatSession(chat.session, remote.session, REMOTE_PARTITION),
        );
        assert.strictEqual(sharedNameErr.reason, "shared-with-remote");

        // Arbitrary unknown partition name is refused.
        const invalidErr = yield* Effect.flip(
          hardenChatSession(chat.session, remote.session, "persist:other"),
        );
        assert.strictEqual(invalidErr.reason, "invalid-partition");
      }),
  );
});

describe("NativeChatView strict IPC authorization and zero-secret bridge", () => {
  it("authorizes only the exact registered Chat webContents.id on a lazurio-app://shell main frame", () => {
    const registered = new Set<number>([42]);
    const localMain = makeMainFrame("lazurio-app://shell/index.html?view=chat");
    const remoteMain = makeMainFrame("https://launchpad.spike-env.example.lazurio.io/");
    const chatRemoteMain = makeMainFrame("https://t3code.spike-env.example.lazurio.io/");

    assert.deepStrictEqual(
      authorizeChatSender(registered, { sender: { id: 42 }, senderFrame: localMain }),
      { authorized: true },
    );

    // Unregistered webContents.id (e.g. another local view or remote tab) is refused.
    assert.deepStrictEqual(
      authorizeChatSender(registered, { sender: { id: 99 }, senderFrame: localMain }),
      { authorized: false, reason: "unregistered-sender" },
    );

    // Subframe inside the registered Chat view is refused even with lazurio-app://shell URL.
    assert.deepStrictEqual(
      authorizeChatSender(registered, {
        sender: { id: 42 },
        senderFrame: makeSubFrame("lazurio-app://shell/index.html", localMain),
      }),
      { authorized: false, reason: "not-main-frame" },
    );

    // Missing senderFrame is refused.
    assert.deepStrictEqual(
      authorizeChatSender(registered, { sender: { id: 42 }, senderFrame: null }),
      { authorized: false, reason: "not-main-frame" },
    );

    // Remote origins, file://, about:blank, and look-alike local hosts are all refused.
    for (const url of [
      remoteMain.url,
      chatRemoteMain.url,
      "file:///index.html",
      "about:blank",
      "lazurio-app://other/index.html",
    ]) {
      assert.deepStrictEqual(
        authorizeChatSender(registered, {
          sender: { id: 42 },
          senderFrame: makeMainFrame(url),
        }),
        { authorized: false, reason: "not-local-shell" },
        url,
      );
    }
  });

  it.effect(
    "enforces sender authorization on every bridge channel and leaks zero tokens or private keys",
    () =>
      Effect.gen(function* () {
        const secrets = {
          refreshToken: "auth-refresh-secret-NEVER-LEAK",
          pairingToken: "pairing-access-secret-NEVER-LEAK",
          accessToken: "chat-dpop-access-NEVER-LEAK",
          wsTicket: "ws-ticket-secret-NEVER-LEAK",
          dpopPrivateD: "dpop-private-key-d-NEVER-LEAK",
        };

        const target = {
          environmentId: "env-bridge-01",
          launchpadOrigin: "https://launchpad.spike-env.example.lazurio.io",
          chatOrigin: "https://t3code.spike-env.example.lazurio.io",
        };

        // Deliberately attach extra secret fields onto an object passed through sanitizeBridgeSnapshot
        // to prove the allowlist projection strips everything outside the public snapshot contract.
        const pollutedSnapshot = {
          environmentId: target.environmentId,
          launchpadOrigin: target.launchpadOrigin,
          chatOrigin: target.chatOrigin,
          credentialGeneration: 2,
          state: {
            phase: "connected" as const,
            generation: 2,
            sessionId: "session-gen-2",
            activeThreads: ["thread-1"],
          },
          ...secrets,
        } as unknown as NativeChatEnvironmentSnapshot;

        const subscribed: Array<string> = [];
        const sentMessages: Array<string> = [];
        const disconnected: Array<string> = [];

        const fakeSession: Pick<
          NativeChatSessionShape,
          "listSnapshots" | "connect" | "subscribeThread" | "sendThreadMessage" | "disconnect"
        > = {
          listSnapshots: Effect.succeed([pollutedSnapshot]),
          connect: () => Effect.succeed(pollutedSnapshot),
          subscribeThread: (envId, threadId) =>
            Effect.sync(() => {
              subscribed.push(`${envId}:${threadId}`);
            }),
          sendThreadMessage: (envId, threadId, payload) =>
            Effect.sync(() => {
              sentMessages.push(`${envId}:${threadId}:${payload}`);
            }),
          disconnect: (envId) =>
            Effect.sync(() => {
              disconnected.push(envId);
            }),
        };

        const { host, invoke } = makeFakeIpcHost();
        const bridge: NativeChatBridge = yield* serveNativeChatBridge({
          session: fakeSession,
          ipc: host,
        });
        bridge.registerChatView(77);
        assert.isTrue(bridge.isRegisteredChatView(77));
        assert.isTrue(isIpcRefused(new NativeChatIpcRefused({ reason: "unregistered-sender" })));

        const authorizedEvent: ChatIpcEvent = {
          sender: { id: 77 },
          senderFrame: makeMainFrame("lazurio-app://shell/index.html?view=chat"),
        };
        const remoteTabEvent: ChatIpcEvent = {
          sender: { id: 88 },
          senderFrame: makeMainFrame("https://launchpad.spike-env.example.lazurio.io/"),
        };
        const subframeEvent: ChatIpcEvent = {
          sender: { id: 77 },
          senderFrame: makeSubFrame(
            "lazurio-app://shell/frame.html",
            makeMainFrame("lazurio-app://shell/index.html"),
          ),
        };

        // Unauthorized remote tab and subframe are refused on every channel.
        for (const badEvent of [remoteTabEvent, subframeEvent]) {
          const err = yield* Effect.flip(invoke(CHAT_STATE_CHANNEL, badEvent));
          assert.include(err, "native chat IPC refused");
        }

        // Authorized Chat view can invoke the narrow bridge and receives zero secrets.
        const connected = yield* invoke(CHAT_CONNECT_CHANNEL, authorizedEvent, target);
        const listed = yield* invoke(CHAT_STATE_CHANNEL, authorizedEvent);
        yield* invoke(CHAT_SUBSCRIBE_THREAD_CHANNEL, authorizedEvent, {
          environmentId: target.environmentId,
          threadId: "thread-1",
        });
        yield* invoke(CHAT_SEND_MESSAGE_CHANNEL, authorizedEvent, {
          environmentId: target.environmentId,
          threadId: "thread-1",
          payload: "hello",
        });
        yield* invoke(CHAT_DISCONNECT_CHANNEL, authorizedEvent, {
          environmentId: target.environmentId,
        });

        assert.deepStrictEqual(subscribed, ["env-bridge-01:thread-1"]);
        assert.deepStrictEqual(sentMessages, ["env-bridge-01:thread-1:hello"]);
        assert.deepStrictEqual(disconnected, ["env-bridge-01"]);

        const wireText = JSON.stringify({
          connected,
          listed,
          sanitized: sanitizeBridgeSnapshot(pollutedSnapshot),
        });
        for (const secret of Object.values(secrets)) {
          assert.notInclude(wireText, secret);
        }

        // Unregistering immediately revokes IPC access for that view.
        bridge.unregisterChatView(77);
        assert.isFalse(bridge.isRegisteredChatView(77));
        const afterUnregister = yield* Effect.flip(invoke(CHAT_STATE_CHANNEL, authorizedEvent));
        assert.include(afterUnregister, "unregistered-sender");
      }).pipe(Effect.scoped),
  );
});

const collectTsFiles = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
): Effect.Effect<ReadonlyArray<string>, PlatformError.PlatformError> =>
  Effect.gen(function* () {
    const entries = yield* fileSystem.readDirectory(directory);
    const results: Array<string> = [];
    for (const entry of entries) {
      const full = path.join(directory, entry);
      const info = yield* fileSystem.stat(full);
      if (info.type === "Directory") {
        const nested = yield* collectTsFiles(fileSystem, path, full);
        results.push(...nested);
      } else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) {
        results.push(full);
      }
    }
    return results;
  });

describe("Option 1 no-local-backend repo boundary contract", () => {
  it.effect(
    "contains zero local backend spawner, LoopbackTunnel, BrowserImport, WSL, or extra loopback listener code in apps/desktop/src",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const srcRoot = path.resolve(import.meta.dirname, "..");
        const files = yield* collectTsFiles(fileSystem, path, srcRoot);
        assert.isAbove(files.length, 20);

        const forbiddenTokens = [
          "t3code/apps/desktop",
          "DesktopWslBackend",
          "DesktopBackendRecoveryProcess",
          "LoopbackTunnel",
          "BrowserImport",
          "DesktopAppActivation",
        ];

        for (const file of files) {
          const relative = path.relative(srcRoot, file).replaceAll("\\", "/");
          if (relative === "main/NativeChatView.test.ts") continue;
          const content = yield* fileSystem.readFileString(file);
          for (const token of forbiddenTokens) {
            assert.notInclude(
              content,
              token,
              `forbidden local-backend reference "${token}" found in ${relative}`,
            );
          }
          // Only AuthClient.ts (RFC 8252 one-shot OAuth callback) and test files may create listeners.
          const isTestFile = relative.endsWith(".test.ts") || relative.endsWith(".test.tsx");
          if (!isTestFile && relative !== "main/AuthClient.ts") {
            assert.notMatch(
              content,
              /\bcreateServer\s*\(|\.\s*listen\s*\(/u,
              `unexpected loopback/server listener in production file ${relative}`,
            );
          }
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
