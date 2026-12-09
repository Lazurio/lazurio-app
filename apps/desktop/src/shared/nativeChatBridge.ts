// Narrow IPC contract between the isolated Native Chat view (`persist:lazurio-chat`, served with
// `chat-preload.cjs`) and the main process. Remote pages and other local windows never receive
// this bridge, and no token, ticket, cookie, private key, or raw Chat origin ever crosses these
// 5 internal channels.

export const CHAT_STATE_CHANNEL = "lazurio:chat-state";
export const CHAT_CONNECT_CHANNEL = "lazurio:chat-connect";
export const CHAT_SUBSCRIBE_THREAD_CHANNEL = "lazurio:chat-subscribe-thread";
export const CHAT_SEND_MESSAGE_CHANNEL = "lazurio:chat-send-message";
export const CHAT_DISCONNECT_CHANNEL = "lazurio:chat-disconnect";

export interface NativeChatEnvironmentChoice {
  // Opaque catalog key used only for IPC calls, never shown as a technical ID in the UI.
  readonly environmentId: string;
  readonly name: string;
  readonly organization?: string;
}

export interface NativeChatBridgeThread {
  // Opaque thread identifier used only for IPC calls, never shown as a technical ID in the UI.
  readonly threadId: string;
  // Sanitized human title (empty string when untitled; UI substitutes a localized fallback label).
  readonly title: string;
  // Valid ISO timestamp of last activity, used only to disambiguate colliding thread titles.
  readonly updatedAt?: string;
}

interface NativeChatBridgeSearch {
  readonly query: string;
  readonly results: ReadonlyArray<NativeChatBridgeThread>;
  readonly failed?: boolean;
}

interface NativeChatGetStateInput {
  readonly refresh?: boolean;
  readonly loadOlderFor?: string;
  readonly search?: {
    readonly environmentId: string;
    readonly query: string;
  };
}

// Closed public state projection: contains zero free-form error strings, URLs, or session IDs.
export type NativeChatBridgeState =
  | { readonly phase: "idle"; readonly wipeFailed?: boolean }
  | { readonly phase: "pairing" }
  | {
      readonly phase: "connected";
      readonly activeThreads: ReadonlyArray<string>;
      readonly availableThreads: ReadonlyArray<NativeChatBridgeThread>;
      readonly threadsLoadFailed?: boolean;
      readonly threadsSnapshotTruncated?: boolean;
      readonly hasOlderThreads?: boolean;
      readonly olderThreadsCount?: number;
      readonly olderThreadsLoadFailed?: boolean;
      readonly search?: NativeChatBridgeSearch;
    }
  | {
      readonly phase: "re-pairing";
      readonly activeThreads: ReadonlyArray<string>;
      readonly availableThreads: ReadonlyArray<NativeChatBridgeThread>;
      readonly threadsLoadFailed?: boolean;
      readonly threadsSnapshotTruncated?: boolean;
      readonly hasOlderThreads?: boolean;
      readonly olderThreadsCount?: number;
      readonly olderThreadsLoadFailed?: boolean;
      readonly search?: NativeChatBridgeSearch;
    }
  | {
      readonly phase: "outage";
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
  readonly name: string;
  readonly organization?: string;
  readonly state: NativeChatBridgeState;
}

export interface NativeChatBridgeView {
  readonly environments: ReadonlyArray<NativeChatEnvironmentChoice>;
  readonly connections: ReadonlyArray<NativeChatBridgeSnapshot>;
  // True when a startup or earlier credential wipe failed and is still pending retry on disk.
  readonly pendingWipeWarning?: boolean;
}

export interface NativeChatBridgeApi {
  readonly getState: (input?: NativeChatGetStateInput) => Promise<NativeChatBridgeView>;
  readonly connect: (input: {
    readonly environmentId: string;
  }) => Promise<NativeChatBridgeSnapshot>;
  readonly subscribeThread: (input: {
    readonly environmentId: string;
    readonly threadId: string;
  }) => Promise<void>;
  readonly sendMessage: (input: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly payload: string;
  }) => Promise<void>;
  readonly disconnect: (input: { readonly environmentId: string }) => Promise<void>;
}
