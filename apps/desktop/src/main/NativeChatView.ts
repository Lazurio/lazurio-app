import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

import { hardenSession } from "./Hardening.ts";
import { REMOTE_PARTITION } from "./MainWindow.ts";
import {
  NativeChatSessionError,
  type NativeChatEnvironmentSnapshot,
  type NativeChatSessionShape,
  type NativeChatState,
} from "./NativeChatSession.ts";
import { EnvironmentChatTargetSchema, type EnvironmentChatTarget } from "./NativeChatTransport.ts";
import { destinationOf, LOCAL_ORIGIN } from "./Navigation.ts";

// Isolated Native Chat partition (`persist:lazurio-chat`, verified distinct from
// `persist:lazurio-remote` and `defaultSession`) and narrow IPC bridge seam: enforces live
// registered Chat webContents.id + `lazurio-app://shell/` main frame and allowlisted outputs only.

export const CHAT_PARTITION = "persist:lazurio-chat";

export const CHAT_STATE_CHANNEL = "lazurio:chat-state";
export const CHAT_CONNECT_CHANNEL = "lazurio:chat-connect";
export const CHAT_SUBSCRIBE_THREAD_CHANNEL = "lazurio:chat-subscribe-thread";
export const CHAT_SEND_MESSAGE_CHANNEL = "lazurio:chat-send-message";
export const CHAT_DISCONNECT_CHANNEL = "lazurio:chat-disconnect";

export const MAX_CHAT_IPC_PAYLOAD_BYTES = 1024 * 1024;

export class NativeChatPartitionError extends Schema.TaggedError<NativeChatPartitionError>()(
  "NativeChatPartitionError",
  {
    reason: Schema.Literals([
      "shared-with-remote",
      "shared-with-default",
      "invalid-partition",
      "session-unavailable",
    ]),
    partition: Schema.String,
  },
) {
  override get message(): string {
    return `native chat partition: ${this.reason} (${this.partition})`;
  }
}

export class NativeChatIpcRefused extends Schema.TaggedError<NativeChatIpcRefused>()(
  "NativeChatIpcRefused",
  {
    reason: Schema.Literals([
      "unregistered-sender",
      "destroyed-sender",
      "not-main-frame",
      "not-local-shell",
      "invalid-argument",
    ]),
  },
) {
  override get message(): string {
    return `native chat IPC refused: ${this.reason}`;
  }
}

// Closed allowlisted error codes returned across IPC: never carries environmentId, URLs, or detail.
export class NativeChatBridgeError extends Schema.TaggedError<NativeChatBridgeError>()(
  "NativeChatBridgeError",
  {
    code: Schema.Literals([
      "duplicate-environment",
      "unknown-environment",
      "not-connected",
      "persist-failed",
      "wipe-failed",
      "signed-out",
      "scope-not-granted",
      "refused",
      "outage",
      "unexpected",
    ]),
  },
) {
  override get message(): string {
    return `native chat bridge error: ${this.code}`;
  }
}

// Narrow WebContentsView options for the isolated Chat view: sandboxed, context-isolated, no Node,
// no webview tag, and pinned to CHAT_PARTITION (never REMOTE_PARTITION).
export const chatViewOptions = (
  preloadPath: string,
): Electron.WebContentsViewConstructorOptions => ({
  webPreferences: {
    preload: preloadPath,
    partition: CHAT_PARTITION,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    navigateOnDragDrop: false,
    spellcheck: false,
  },
});

export interface ChatSessionProvider {
  readonly fromPartition: (partition: string) => Electron.Session;
  readonly defaultSession: Electron.Session;
}

export interface HardenChatSessionOptions {
  readonly sessions?: ChatSessionProvider;
  readonly partition?: string;
}

const storagePathOf = (session: Electron.Session): string | null =>
  typeof session.getStoragePath === "function" ? session.getStoragePath() : null;

const resolveElectronSessions = (
  partition: string,
): Effect.Effect<ChatSessionProvider, NativeChatPartitionError> => {
  const electronSession: typeof Electron.session | undefined = Electron.session;
  if (
    electronSession === undefined ||
    typeof electronSession.fromPartition !== "function" ||
    electronSession.defaultSession === undefined
  ) {
    return Effect.fail(new NativeChatPartitionError({ reason: "session-unavailable", partition }));
  }
  return Effect.succeed({
    fromPartition: (name) => electronSession.fromPartition(name),
    defaultSession: electronSession.defaultSession,
  });
};

// Resolves `persist:lazurio-chat` authoritatively by partition, proves it is distinct (by identity
// and storage path) from both `persist:lazurio-remote` and `defaultSession`, then hardens it.
export const hardenChatSession = Effect.fn("NativeChatView.hardenChatSession")(function* (
  options: HardenChatSessionOptions = {},
) {
  const partition = options.partition ?? CHAT_PARTITION;
  if (partition === REMOTE_PARTITION) {
    return yield* new NativeChatPartitionError({
      reason: "shared-with-remote",
      partition,
    });
  }
  if (partition !== CHAT_PARTITION) {
    return yield* new NativeChatPartitionError({
      reason: "invalid-partition",
      partition,
    });
  }
  const provider =
    options.sessions !== undefined ? options.sessions : yield* resolveElectronSessions(partition);
  const chatSession = provider.fromPartition(partition);
  const remoteSession = provider.fromPartition(REMOTE_PARTITION);
  const defaultSession = provider.defaultSession;

  if (chatSession === remoteSession) {
    return yield* new NativeChatPartitionError({
      reason: "shared-with-remote",
      partition,
    });
  }
  if (chatSession === defaultSession) {
    return yield* new NativeChatPartitionError({
      reason: "shared-with-default",
      partition,
    });
  }
  const chatPath = storagePathOf(chatSession);
  const remotePath = storagePathOf(remoteSession);
  const defaultPath = storagePathOf(defaultSession);
  if (chatPath !== null && remotePath !== null && chatPath === remotePath) {
    return yield* new NativeChatPartitionError({
      reason: "shared-with-remote",
      partition,
    });
  }
  if (chatPath !== null && defaultPath !== null && chatPath === defaultPath) {
    return yield* new NativeChatPartitionError({
      reason: "shared-with-default",
      partition,
    });
  }
  yield* hardenSession(chatSession);
  return chatSession;
});

export interface ChatIpcFrame {
  readonly url: string;
  readonly top: ChatIpcFrame | null;
  readonly parent: ChatIpcFrame | null;
}

export interface ChatIpcEvent {
  readonly sender: {
    readonly id: number;
    readonly isDestroyed?: () => boolean;
  };
  readonly senderFrame: ChatIpcFrame | null;
}

export interface ChatIpcHost {
  readonly handle: (
    channel: string,
    listener: (event: ChatIpcEvent, argument: unknown) => Promise<unknown>,
  ) => void;
  readonly removeHandler: (channel: string) => void;
}

export type ChatSenderCheck =
  | { readonly authorized: true }
  | {
      readonly authorized: false;
      readonly reason: Exclude<NativeChatIpcRefused["reason"], "invalid-argument">;
    };

// Checks live registered Chat webContents.id AND exact `lazurio-app://shell/` main frame.
export const authorizeChatSender = (
  registeredChatWebContentsIds: ReadonlySet<number>,
  event: ChatIpcEvent,
): ChatSenderCheck => {
  if (event.sender.isDestroyed?.() === true) {
    return { authorized: false, reason: "destroyed-sender" };
  }
  if (!registeredChatWebContentsIds.has(event.sender.id)) {
    return { authorized: false, reason: "unregistered-sender" };
  }
  const frame = event.senderFrame;
  if (frame === null || frame.parent !== null || frame.top !== frame) {
    return { authorized: false, reason: "not-main-frame" };
  }
  if (destinationOf(frame.url)._tag !== "Local" || !frame.url.startsWith(`${LOCAL_ORIGIN}/`)) {
    return { authorized: false, reason: "not-local-shell" };
  }
  return { authorized: true };
};

// Closed public state projection: contains zero free-form error or outage reason strings.
export type NativeChatBridgeState =
  | { readonly phase: "idle"; readonly wipeFailed?: boolean }
  | { readonly phase: "pairing"; readonly generation: number }
  | {
      readonly phase: "connected";
      readonly generation: number;
      readonly sessionId?: string;
      readonly activeThreads: ReadonlyArray<string>;
    }
  | {
      readonly phase: "re-pairing";
      readonly generation: number;
      readonly activeThreads: ReadonlyArray<string>;
    }
  | {
      readonly phase: "outage";
      readonly generation: number;
      readonly attempt: number;
      readonly retryInMs: number;
      readonly code: "outage";
    }
  | {
      readonly phase: "needs-sign-in";
      readonly reason: "scope-not-granted" | "signed-out";
      readonly wipeFailed?: boolean;
    }
  | {
      readonly phase: "refused";
      readonly status?: 401 | 403 | 409;
      readonly reason: "unauthorized" | "forbidden" | "conflict" | "lease-revoked";
      readonly wipeFailed?: boolean;
    };

export interface NativeChatBridgeSnapshot {
  readonly environmentId: string;
  readonly chatOrigin: string;
  readonly credentialGeneration: number;
  readonly state: NativeChatBridgeState;
}

const allowlistedRefusalStatus = (status: number | undefined): 401 | 403 | 409 | undefined =>
  status === 401 || status === 403 || status === 409 ? status : undefined;

// Explicit allowlist projection: guarantees no tokens, tickets, cookies, private keys, or raw
// arbitrary error text ever cross the Chat IPC bridge.
const sanitizeState = (state: NativeChatState): NativeChatBridgeState => {
  switch (state.phase) {
    case "idle":
      return {
        phase: "idle",
        ...(state.wipeFailed === true ? { wipeFailed: true } : {}),
      };
    case "pairing":
      return { phase: "pairing", generation: state.generation };
    case "connected":
      return {
        phase: "connected",
        generation: state.generation,
        ...(state.sessionId === undefined ? {} : { sessionId: state.sessionId }),
        activeThreads: [...state.activeThreads],
      };
    case "re-pairing":
      return {
        phase: "re-pairing",
        generation: state.generation,
        activeThreads: [...state.activeThreads],
      };
    case "outage":
      return {
        phase: "outage",
        generation: state.generation,
        attempt: state.attempt,
        retryInMs: state.retryInMs,
        code: "outage",
      };
    case "needs-sign-in":
      return {
        phase: "needs-sign-in",
        reason: state.reason,
        ...(state.wipeFailed === true ? { wipeFailed: true } : {}),
      };
    case "refused": {
      const status = allowlistedRefusalStatus(state.status);
      return {
        phase: "refused",
        ...(status === undefined ? {} : { status }),
        reason: state.reason,
        ...(state.wipeFailed === true ? { wipeFailed: true } : {}),
      };
    }
  }
};

export const sanitizeBridgeSnapshot = (
  snapshot: NativeChatEnvironmentSnapshot,
): NativeChatBridgeSnapshot => ({
  environmentId: snapshot.environmentId,
  chatOrigin: snapshot.chatOrigin,
  credentialGeneration: snapshot.credentialGeneration,
  state: sanitizeState(snapshot.state),
});

const isIpcRefused = Schema.is(NativeChatIpcRefused);
const isSessionError = Schema.is(NativeChatSessionError);

const mapToPublicBridgeError = (error: unknown): NativeChatIpcRefused | NativeChatBridgeError => {
  if (isIpcRefused(error)) return error;
  if (isSessionError(error)) return new NativeChatBridgeError({ code: error.reason });
  return new NativeChatBridgeError({ code: "unexpected" });
};

const decodeNoArgument = Schema.decodeUnknownEffect(Schema.Undefined);
const decodeTarget = Schema.decodeUnknownEffect(EnvironmentChatTargetSchema);
const decodeSubscribeInput = Schema.decodeUnknownEffect(
  Schema.Struct({
    environmentId: Schema.String,
    threadId: Schema.String,
  }),
);
const decodeSendMessageInput = Schema.decodeUnknownEffect(
  Schema.Struct({
    environmentId: Schema.String,
    threadId: Schema.String,
    payload: Schema.String,
  }),
);
const decodeEnvironmentIdInput = Schema.decodeUnknownEffect(
  Schema.Struct({
    environmentId: Schema.String,
  }),
);

const ENVIRONMENT_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/u;
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

const invalidArgument = new NativeChatIpcRefused({ reason: "invalid-argument" });

const validateChatTarget = (
  target: EnvironmentChatTarget,
): Effect.Effect<EnvironmentChatTarget, NativeChatIpcRefused> => {
  if (!ENVIRONMENT_ID_PATTERN.test(target.environmentId)) {
    return Effect.fail(invalidArgument);
  }
  const url = URL.parse(target.chatOrigin);
  if (
    url === null ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.origin !== target.chatOrigin
  ) {
    return Effect.fail(invalidArgument);
  }
  const host = url.hostname.toLowerCase();
  const labels = host.split(".");
  if (
    host.endsWith(".") ||
    !host.startsWith("t3code.") ||
    !host.endsWith(".lazurio.io") ||
    labels.length < 4 ||
    !labels.every((label) => DNS_LABEL_PATTERN.test(label))
  ) {
    return Effect.fail(invalidArgument);
  }
  return Effect.succeed({
    environmentId: target.environmentId,
    chatOrigin: `https://${host}`,
  });
};

const requireNonEmpty = (value: string): Effect.Effect<string, NativeChatIpcRefused> =>
  value.trim().length > 0 ? Effect.succeed(value) : Effect.fail(invalidArgument);

const checkPayloadSize = (payload: string): Effect.Effect<string, NativeChatIpcRefused> =>
  new TextEncoder().encode(payload).byteLength <= MAX_CHAT_IPC_PAYLOAD_BYTES
    ? Effect.succeed(payload)
    : Effect.fail(invalidArgument);

export interface NativeChatBridgeOptions {
  readonly session: Pick<
    NativeChatSessionShape,
    "listSnapshots" | "connect" | "subscribeThread" | "sendThreadMessage" | "disconnect"
  >;
  // Tests may inject a lightweight IPC host; production defaults to Electron.ipcMain.
  readonly ipc?: ChatIpcHost;
}

export interface NativeChatBridge {
  readonly registerChatView: (webContentsId: number) => void;
  readonly unregisterChatView: (webContentsId: number) => void;
  readonly isRegisteredChatView: (webContentsId: number) => boolean;
}

const electronIpcHost = (): ChatIpcHost => ({
  handle: (channel, listener) => {
    Electron.ipcMain.handle(channel, (event, argument: unknown) =>
      listener(event as unknown as ChatIpcEvent, argument),
    );
  },
  removeHandler: (channel) => {
    Electron.ipcMain.removeHandler(channel);
  },
});

// Serves the narrow, Schema-validated Native Chat IPC seam strictly to registered live Chat views
// on `lazurio-app://shell/` main frames, projecting both outputs and errors to closed allowlists.
export const serveNativeChatBridge = Effect.fn("NativeChatView.serveNativeChatBridge")(function* (
  options: NativeChatBridgeOptions,
) {
  const registered = new Set<number>();
  let closed = false;
  const ipc = options.ipc ?? electronIpcHost();
  const services = yield* Effect.context<never>();
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromiseWith(services)(effect);

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true;
      registered.clear();
    }),
  );

  const registerChannel = <A, E>(
    channel: string,
    handler: (argument: unknown) => Effect.Effect<A, E>,
  ) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        ipc.handle(channel, (event, argument) => {
          const check = authorizeChatSender(registered, event);
          if (!check.authorized) {
            return run(Effect.fail(new NativeChatIpcRefused({ reason: check.reason })));
          }
          return run(
            handler(argument).pipe(
              Effect.mapError(mapToPublicBridgeError),
              Effect.catchDefect(() =>
                Effect.fail(new NativeChatBridgeError({ code: "unexpected" })),
              ),
            ),
          );
        });
      }),
      () => Effect.sync(() => ipc.removeHandler(channel)),
    );

  yield* registerChannel(CHAT_STATE_CHANNEL, (argument) =>
    decodeNoArgument(argument).pipe(
      Effect.mapError(() => invalidArgument),
      Effect.andThen(options.session.listSnapshots),
      Effect.map((snapshots) => snapshots.map(sanitizeBridgeSnapshot)),
    ),
  );
  yield* registerChannel(CHAT_CONNECT_CHANNEL, (argument) =>
    decodeTarget(argument).pipe(
      Effect.mapError(() => invalidArgument),
      Effect.flatMap(validateChatTarget),
      Effect.flatMap(options.session.connect),
      Effect.map(sanitizeBridgeSnapshot),
    ),
  );
  yield* registerChannel(CHAT_SUBSCRIBE_THREAD_CHANNEL, (argument) =>
    decodeSubscribeInput(argument).pipe(
      Effect.mapError(() => invalidArgument),
      Effect.flatMap(({ environmentId, threadId }) =>
        Effect.all([requireNonEmpty(environmentId), requireNonEmpty(threadId)]).pipe(
          Effect.flatMap(([validEnv, validThread]) =>
            options.session.subscribeThread(validEnv, validThread),
          ),
        ),
      ),
    ),
  );
  yield* registerChannel(CHAT_SEND_MESSAGE_CHANNEL, (argument) =>
    decodeSendMessageInput(argument).pipe(
      Effect.mapError(() => invalidArgument),
      Effect.flatMap(({ environmentId, threadId, payload }) =>
        Effect.all([
          requireNonEmpty(environmentId),
          requireNonEmpty(threadId),
          checkPayloadSize(payload),
        ]).pipe(
          Effect.flatMap(([validEnv, validThread, validPayload]) =>
            options.session.sendThreadMessage(validEnv, validThread, validPayload),
          ),
        ),
      ),
    ),
  );
  yield* registerChannel(CHAT_DISCONNECT_CHANNEL, (argument) =>
    decodeEnvironmentIdInput(argument).pipe(
      Effect.mapError(() => invalidArgument),
      Effect.flatMap(({ environmentId }) =>
        requireNonEmpty(environmentId).pipe(Effect.flatMap(options.session.disconnect)),
      ),
    ),
  );

  return {
    registerChatView: (webContentsId: number) => {
      if (!closed && Number.isSafeInteger(webContentsId) && webContentsId > 0) {
        registered.add(webContentsId);
      }
    },
    unregisterChatView: (webContentsId: number) => {
      registered.delete(webContentsId);
    },
    isRegisteredChatView: (webContentsId: number) => registered.has(webContentsId),
  } satisfies NativeChatBridge;
});
