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
  MAX_CHAT_IPC_PAYLOAD_BYTES,
  NativeChatIpcRefused,
  NativeChatPartitionError,
  sanitizeBridgeSnapshot,
  serveNativeChatBridge,
  type ChatIpcEvent,
  type ChatIpcFrame,
  type ChatIpcHost,
  type ChatSenderCheck,
  type HardenChatSessionOptions,
  type NativeChatBridge,
  type NativeChatBridgeOptions,
  type NativeChatBridgeSnapshot,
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

const makeDetachedFrame = (url: string): ChatIpcFrame => ({
  url,
  top: null,
  parent: null,
});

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
    assert.strictEqual(options.webPreferences?.allowRunningInsecureContent, false);
    assert.strictEqual(options.webPreferences?.webviewTag, false);
    assert.strictEqual(options.webPreferences?.navigateOnDragDrop, false);
    assert.strictEqual(options.webPreferences?.spellcheck, false);
  });

  it.effect(
    "hardens persist:lazurio-chat separately and refuses sharing a session with persist:lazurio-remote or defaultSession",
    () =>
      Effect.gen(function* () {
        const chat = makeFakeSession();
        const remote = makeFakeSession();
        const defaultSess = makeFakeSession();

        const validOptions: HardenChatSessionOptions = {
          remoteSession: remote.session,
          defaultSession: defaultSess.session,
          partition: CHAT_PARTITION,
        };
        yield* hardenChatSession(chat.session, validOptions);
        assert.isTrue(chat.recorded.permissionRequestHandler);
        assert.isTrue(chat.recorded.permissionCheckHandler);
        assert.isTrue(chat.recorded.devicePermissionHandler);
        assert.isTrue(chat.recorded.displayMediaRequestHandler);
        assert.strictEqual(chat.recorded.devicePermissionResult, false);
        assert.isFalse(remote.recorded.permissionRequestHandler);
        assert.isFalse(defaultSess.recorded.permissionRequestHandler);

        // Sharing the exact same session object with remote is refused.
        const sharedRemoteErr = yield* Effect.flip(
          hardenChatSession(remote.session, {
            remoteSession: remote.session,
            defaultSession: defaultSess.session,
          }),
        );
        assert.isTrue(isPartitionError(sharedRemoteErr));
        assert.strictEqual(sharedRemoteErr.reason, "shared-with-remote");

        // Sharing the exact same session object with defaultSession is refused.
        const sharedDefaultErr = yield* Effect.flip(
          hardenChatSession(defaultSess.session, {
            remoteSession: remote.session,
            defaultSession: defaultSess.session,
          }),
        );
        assert.strictEqual(sharedDefaultErr.reason, "shared-with-default");

        // Using REMOTE_PARTITION name for chat is refused.
        const sharedNameErr = yield* Effect.flip(
          hardenChatSession(chat.session, {
            remoteSession: remote.session,
            partition: REMOTE_PARTITION,
          }),
        );
        assert.strictEqual(sharedNameErr.reason, "shared-with-remote");

        // Arbitrary unknown partition name is refused.
        const invalidErr = yield* Effect.flip(
          hardenChatSession(chat.session, {
            remoteSession: remote.session,
            partition: "persist:other",
          }),
        );
        assert.strictEqual(invalidErr.reason, "invalid-partition");
      }),
  );
});

describe("NativeChatView strict IPC authorization and zero-secret bridge", () => {
  it("authorizes only a live registered Chat webContents.id on a lazurio-app://shell/ main frame", () => {
    const registered = new Set<number>([42]);
    const localMain = makeMainFrame("lazurio-app://shell/index.html?view=chat");

    const okCheck: ChatSenderCheck = authorizeChatSender(registered, {
      sender: { id: 42, isDestroyed: () => false },
      senderFrame: localMain,
    });
    assert.deepStrictEqual(okCheck, { authorized: true });

    // Destroyed sender is refused even if its id is still registered.
    assert.deepStrictEqual(
      authorizeChatSender(registered, {
        sender: { id: 42, isDestroyed: () => true },
        senderFrame: localMain,
      }),
      { authorized: false, reason: "destroyed-sender" },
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

    // Detached frame (top === null) or missing senderFrame is refused.
    assert.deepStrictEqual(
      authorizeChatSender(registered, {
        sender: { id: 42 },
        senderFrame: makeDetachedFrame("lazurio-app://shell/index.html"),
      }),
      { authorized: false, reason: "not-main-frame" },
    );
    assert.deepStrictEqual(
      authorizeChatSender(registered, { sender: { id: 42 }, senderFrame: null }),
      { authorized: false, reason: "not-main-frame" },
    );

    // Remote origins, credentialed shell URLs, file://, about:blank, and look-alike hosts are refused.
    for (const url of [
      "https://launchpad.env-01.example.lazurio.io/",
      "https://t3code.env-01.example.lazurio.io/",
      "file:///index.html",
      "about:blank",
      "lazurio-app://other/index.html",
      "lazurio-app://user:pass@shell/index.html",
      "lazurio-app://shell:8080/index.html",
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
    "enforces sender authorization, input validation, zero-secret projection, and scope cleanup across all 5 channels",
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
          chatOrigin: "https://t3code.env-01.example.lazurio.io",
        };

        // Attach extra secret fields onto an object passed through sanitizeBridgeSnapshot to prove
        // the allowlist projection strips everything outside the public snapshot contract.
        const pollutedSnapshot = {
          environmentId: target.environmentId,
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

        // Also verify outage.reason redacts embedded query/header tokens.
        const outageSnapshot: NativeChatEnvironmentSnapshot = {
          environmentId: target.environmentId,
          chatOrigin: target.chatOrigin,
          credentialGeneration: 2,
          state: {
            phase: "outage",
            generation: 2,
            attempt: 1,
            retryInMs: 15_000,
            reason: `ws failed https://t3code.env-01.example.lazurio.io/ws?wsTicket=${secrets.wsTicket}&dpop=${secrets.dpopPrivateD}`,
          },
        };
        const sanitizedOutage: NativeChatBridgeSnapshot = sanitizeBridgeSnapshot(outageSnapshot);
        assert.notInclude(JSON.stringify(sanitizedOutage), secrets.wsTicket);
        assert.notInclude(JSON.stringify(sanitizedOutage), secrets.dpopPrivateD);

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

        const { host, handlers, invoke } = makeFakeIpcHost();
        const bridgeOptions: NativeChatBridgeOptions = {
          session: fakeSession,
          ipc: host,
        };

        let capturedBridge: NativeChatBridge | undefined;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const bridge = yield* serveNativeChatBridge(bridgeOptions);
            capturedBridge = bridge;
            bridge.registerChatView(77);
            bridge.registerChatView(-1);
            bridge.registerChatView(0);
            assert.isTrue(bridge.isRegisteredChatView(77));
            assert.isFalse(bridge.isRegisteredChatView(-1));
            assert.isFalse(bridge.isRegisteredChatView(0));
            assert.isTrue(
              isIpcRefused(new NativeChatIpcRefused({ reason: "unregistered-sender" })),
            );

            const authorizedEvent: ChatIpcEvent = {
              sender: { id: 77, isDestroyed: () => false },
              senderFrame: makeMainFrame("lazurio-app://shell/index.html?view=chat"),
            };
            const remoteTabEvent: ChatIpcEvent = {
              sender: { id: 88 },
              senderFrame: makeMainFrame("https://launchpad.env-01.example.lazurio.io/"),
            };
            const subframeEvent: ChatIpcEvent = {
              sender: { id: 77 },
              senderFrame: makeSubFrame(
                "lazurio-app://shell/frame.html",
                makeMainFrame("lazurio-app://shell/index.html"),
              ),
            };

            // Unauthorized remote tab and subframe are refused on every single channel.
            for (const channel of [
              CHAT_STATE_CHANNEL,
              CHAT_CONNECT_CHANNEL,
              CHAT_SUBSCRIBE_THREAD_CHANNEL,
              CHAT_SEND_MESSAGE_CHANNEL,
              CHAT_DISCONNECT_CHANNEL,
            ]) {
              for (const badEvent of [remoteTabEvent, subframeEvent]) {
                const err = yield* Effect.flip(invoke(channel, badEvent));
                assert.include(err, "native chat IPC refused");
              }
            }

            // Invalid inputs (foreign host, credentials in URL, empty IDs, oversized payload) are refused
            // without echoing rejected input values.
            const badTargetErr = yield* Effect.flip(
              invoke(CHAT_CONNECT_CHANNEL, authorizedEvent, {
                environmentId: "env-bad",
                chatOrigin: "https://evil.example.com",
              }),
            );
            assert.include(badTargetErr, "invalid-argument");
            assert.notInclude(badTargetErr, "evil.example.com");

            const emptyThreadErr = yield* Effect.flip(
              invoke(CHAT_SUBSCRIBE_THREAD_CHANNEL, authorizedEvent, {
                environmentId: target.environmentId,
                threadId: "   ",
              }),
            );
            assert.include(emptyThreadErr, "invalid-argument");

            const oversizedPayloadErr = yield* Effect.flip(
              invoke(CHAT_SEND_MESSAGE_CHANNEL, authorizedEvent, {
                environmentId: target.environmentId,
                threadId: "thread-1",
                payload: "x".repeat(MAX_CHAT_IPC_PAYLOAD_BYTES + 1),
              }),
            );
            assert.include(oversizedPayloadErr, "invalid-argument");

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
          }),
        );

        // Closing the bridge scope removes all 5 IPC handlers and rejects further registration.
        assert.strictEqual(handlers.size, 0);
        capturedBridge?.registerChatView(99);
        assert.isFalse(capturedBridge?.isRegisteredChatView(99) ?? true);
      }),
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

describe("Option 1 no-local-backend and zero-runtime-change boundary contract", () => {
  it.effect(
    "keeps main.ts and preload.ts completely untouched without a feature flag and forbids local-backend code in apps/desktop/src",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const srcRoot = path.resolve(import.meta.dirname, "..");

        // Zero runtime change without feature flag: neither main.ts nor preload.ts wires NativeChatView.
        const mainSource = yield* fileSystem.readFileString(path.join(srcRoot, "main/main.ts"));
        const preloadSource = yield* fileSystem.readFileString(
          path.join(srcRoot, "preload/preload.ts"),
        );
        for (const source of [mainSource, preloadSource]) {
          assert.notInclude(source, "NativeChatView");
          assert.notInclude(source, CHAT_PARTITION);
          assert.notInclude(source, CHAT_STATE_CHANNEL);
          assert.notInclude(source, CHAT_CONNECT_CHANNEL);
          assert.notInclude(source, CHAT_SUBSCRIBE_THREAD_CHANNEL);
          assert.notInclude(source, CHAT_SEND_MESSAGE_CHANNEL);
          assert.notInclude(source, CHAT_DISCONNECT_CHANNEL);
        }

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
