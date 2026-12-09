// Narrow IPC contract between the isolated Native Chat view (`persist:lazurio-chat`, served with
// `chat-preload.cjs`) and the main process. Remote pages and other local windows never receive
// this bridge, and no token, ticket, cookie, or private key ever crosses these 5 channels.

export const CHAT_STATE_CHANNEL = "lazurio:chat-state";
export const CHAT_CONNECT_CHANNEL = "lazurio:chat-connect";
export const CHAT_SUBSCRIBE_THREAD_CHANNEL = "lazurio:chat-subscribe-thread";
export const CHAT_SEND_MESSAGE_CHANNEL = "lazurio:chat-send-message";
export const CHAT_DISCONNECT_CHANNEL = "lazurio:chat-disconnect";

export interface NativeChatTarget {
  readonly environmentId: string;
  readonly chatOrigin: string;
}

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

export interface NativeChatBridgeApi {
  readonly getState: () => Promise<ReadonlyArray<NativeChatBridgeSnapshot>>;
  readonly connect: (target: NativeChatTarget) => Promise<NativeChatBridgeSnapshot>;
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
