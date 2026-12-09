import * as Electron from "electron";

import {
  CHAT_CONNECT_CHANNEL,
  CHAT_DISCONNECT_CHANNEL,
  CHAT_SEND_MESSAGE_CHANNEL,
  CHAT_STATE_CHANNEL,
  CHAT_SUBSCRIBE_THREAD_CHANNEL,
  type NativeChatBridgeApi,
  type NativeChatBridgeSnapshot,
} from "../shared/nativeChatBridge.ts";

// Only the isolated Native Chat view (`persist:lazurio-chat`) receives this minimal preload.
// It exposes ONLY the 5 allowlisted Native Chat IPC channels and nothing else: no window.lazurio,
// no ipcRenderer, no Node, no Electron object.

const chatBridge: NativeChatBridgeApi = {
  getState: () =>
    Electron.ipcRenderer.invoke(CHAT_STATE_CHANNEL) as Promise<
      ReadonlyArray<NativeChatBridgeSnapshot>
    >,
  connect: (target) =>
    Electron.ipcRenderer.invoke(CHAT_CONNECT_CHANNEL, target) as Promise<NativeChatBridgeSnapshot>,
  subscribeThread: async (input) => {
    await Electron.ipcRenderer.invoke(CHAT_SUBSCRIBE_THREAD_CHANNEL, input);
  },
  sendMessage: async (input) => {
    await Electron.ipcRenderer.invoke(CHAT_SEND_MESSAGE_CHANNEL, input);
  },
  disconnect: async (input) => {
    await Electron.ipcRenderer.invoke(CHAT_DISCONNECT_CHANNEL, input);
  },
};

Electron.contextBridge.exposeInMainWorld("lazurioChat", chatBridge);
