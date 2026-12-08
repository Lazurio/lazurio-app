import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

import { hardenSession } from "./Hardening.ts";
import { REMOTE_PARTITION } from "./MainWindow.ts";
import {
  type NativeChatEnvironmentSnapshot,
  type NativeChatSessionShape,
  type NativeChatState,
} from "./NativeChatSession.ts";
import { EnvironmentChatTargetSchema } from "./NativeChatTransport.ts";
import { destinationOf, LOCAL_ORIGIN } from "./Navigation.ts";

// Isolated Native Chat partition (`persist:lazurio-chat`, distinct from `persist:lazurio-remote`)
// and narrow IPC bridge seam: enforces exact registered Chat webContents.id + lazurio-app://shell
// main frame authorization, and exposes zero AuthClient tokens, tickets, or DPoP private keys.

export const CHAT_PARTITION = "persist:lazurio-chat";

export const CHAT_STATE_CHANNEL = "lazurio:chat-state";
export const CHAT_CONNECT_CHANNEL = "lazurio:chat-connect";
export const CHAT_SUBSCRIBE_THREAD_CHANNEL = "lazurio:chat-subscribe-thread";
export const CHAT_SEND_MESSAGE_CHANNEL = "lazurio:chat-send-message";
export const CHAT_DISCONNECT_CHANNEL = "lazurio:chat-disconnect";

export class NativeChatPartitionError extends Schema.TaggedError<NativeChatPartitionError>()(
  "NativeChatPartitionError",
  {
    reason: Schema.Literals(["shared-with-remote", "invalid-partition"]),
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
    reason: Schema.Literals(["unregistered-sender", "not-main-frame", "not-local-shell"]),
  },
) {
  override get message(): string {
    return `native chat IPC refused: ${this.reason}`;
  }
}

// Narrow WebContentsView options for the isolated Chat view: sandboxed, context-isolated, no Node,
// and pinned to CHAT_PARTITION (never REMOTE_PARTITION).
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
    spellcheck: false,
  },
});

// Applies Hardening.hardenSession to persist:lazurio-chat and asserts storage/session isolation
// from persist:lazurio-remote.
export const hardenChatSession = Effect.fn("NativeChatView.hardenChatSession")(function* (
  chatSession: Electron.Session,
  remoteSession?: Electron.Session,
  partition: string = CHAT_PARTITION,
) {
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
  if (remoteSession !== undefined && chatSession === remoteSession) {
    return yield* new NativeChatPartitionError({
      reason: "shared-with-remote",
      partition,
    });
  }
  yield* hardenSession(chatSession);
});

export interface ChatIpcFrame {
  readonly url: string;
  readonly top: ChatIpcFrame | null;
  readonly parent: ChatIpcFrame | null;
}

export interface ChatIpcEvent {
  readonly sender: { readonly id: number };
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
  | { readonly authorized: false; readonly reason: NativeChatIpcRefused["reason"] };

// Checks exact registered Chat webContents.id AND main frame URL (`lazurio-app://shell`).
export const authorizeChatSender = (
  registeredChatWebContentsIds: ReadonlySet<number>,
  event: ChatIpcEvent,
): ChatSenderCheck => {
  if (!registeredChatWebContentsIds.has(event.sender.id)) {
    return { authorized: false, reason: "unregistered-sender" };
  }
  const frame = event.senderFrame;
  if (frame === null || frame.parent !== null || (frame.top !== null && frame.top !== frame)) {
    return { authorized: false, reason: "not-main-frame" };
  }
  if (destinationOf(frame.url)._tag !== "Local" || !frame.url.startsWith(`${LOCAL_ORIGIN}/`)) {
    return { authorized: false, reason: "not-local-shell" };
  }
  return { authorized: true };
};

export interface NativeChatBridgeSnapshot {
  readonly environmentId: string;
  readonly launchpadOrigin: string;
  readonly chatOrigin: string;
  readonly credentialGeneration: number;
  readonly state: NativeChatState;
}

// Explicit allowlist projection: guarantees no tokens, tickets, cookies or private keys ever
// leak across the Chat IPC bridge even if upstream objects gain extra properties.
const sanitizeState = (state: NativeChatState): NativeChatState => {
  switch (state.phase) {
    case "idle":
      return { phase: "idle" };
    case "pairing":
      return { phase: "pairing", generation: state.generation };
    case "connected":
      return {
        phase: "connected",
        generation: state.generation,
        sessionId: state.sessionId,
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
        reason: state.reason,
      };
    case "needs-sign-in":
      return { phase: "needs-sign-in", reason: state.reason };
    case "refused":
      return {
        phase: "refused",
        ...(state.status === undefined ? {} : { status: state.status }),
        reason: state.reason,
      };
  }
};

export const sanitizeBridgeSnapshot = (
  snapshot: NativeChatEnvironmentSnapshot,
): NativeChatBridgeSnapshot => ({
  environmentId: snapshot.environmentId,
  launchpadOrigin: snapshot.launchpadOrigin,
  chatOrigin: snapshot.chatOrigin,
  credentialGeneration: snapshot.credentialGeneration,
  state: sanitizeState(snapshot.state),
});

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

// Serves the narrow, Schema-validated Native Chat IPC seam strictly to registered Chat views on
// lazurio-app://shell main frames.
export const serveNativeChatBridge = Effect.fn("NativeChatView.serveNativeChatBridge")(function* (
  options: NativeChatBridgeOptions,
) {
  const registered = new Set<number>();
  const ipc = options.ipc ?? electronIpcHost();
  const services = yield* Effect.context<never>();
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromiseWith(services)(effect);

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
          return run(handler(argument));
        });
      }),
      () => Effect.sync(() => ipc.removeHandler(channel)),
    );

  yield* registerChannel(CHAT_STATE_CHANNEL, (argument) =>
    decodeNoArgument(argument).pipe(
      Effect.andThen(options.session.listSnapshots),
      Effect.map((snapshots) => snapshots.map(sanitizeBridgeSnapshot)),
    ),
  );
  yield* registerChannel(CHAT_CONNECT_CHANNEL, (argument) =>
    decodeTarget(argument).pipe(
      Effect.flatMap(options.session.connect),
      Effect.map(sanitizeBridgeSnapshot),
    ),
  );
  yield* registerChannel(CHAT_SUBSCRIBE_THREAD_CHANNEL, (argument) =>
    decodeSubscribeInput(argument).pipe(
      Effect.flatMap(({ environmentId, threadId }) =>
        options.session.subscribeThread(environmentId, threadId),
      ),
    ),
  );
  yield* registerChannel(CHAT_SEND_MESSAGE_CHANNEL, (argument) =>
    decodeSendMessageInput(argument).pipe(
      Effect.flatMap(({ environmentId, threadId, payload }) =>
        options.session.sendThreadMessage(environmentId, threadId, payload),
      ),
    ),
  );
  yield* registerChannel(CHAT_DISCONNECT_CHANNEL, (argument) =>
    decodeEnvironmentIdInput(argument).pipe(
      Effect.flatMap(({ environmentId }) => options.session.disconnect(environmentId)),
    ),
  );

  return {
    registerChatView: (webContentsId: number) => {
      registered.add(webContentsId);
    },
    unregisterChatView: (webContentsId: number) => {
      registered.delete(webContentsId);
    },
    isRegisteredChatView: (webContentsId: number) => registered.has(webContentsId),
  } satisfies NativeChatBridge;
});
