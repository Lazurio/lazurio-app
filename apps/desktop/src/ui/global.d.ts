import type { LazurioBridge } from "../shared/bridge.ts";
import type { NativeChatBridgeApi } from "../shared/nativeChatBridge.ts";

declare global {
  interface Window {
    readonly lazurio: LazurioBridge;
    readonly lazurioChat?: NativeChatBridgeApi;
  }
}
