import * as Electron from "electron";

import type { Text } from "../ui/messages.ts";
import { destinationOf } from "./Navigation.ts";

// The menu a right-click opens on a page of Lazurio: what a browser offers for editing and links,
// and nothing that gives a page more power (no Inspect, Save as, Print, Back or Reload). Electron
// shows no menu of its own, so without it a right-click did nothing.

export type ContextMenuItem =
  | { readonly kind: "cut" | "copy" | "paste" | "selectAll"; readonly enabled: boolean }
  | { readonly kind: "copyLink" | "openLink"; readonly address: string }
  | { readonly kind: "separator" };

// What a right-click names, in Electron's terms.
export interface ContextMenuPlace {
  readonly isEditable: boolean;
  readonly selectionText: string;
  readonly linkURL: string;
  readonly editFlags: {
    readonly canCut: boolean;
    readonly canCopy: boolean;
    readonly canPaste: boolean;
    readonly canSelectAll: boolean;
  };
}

// A link's address the menu may copy: an address of the web, without credentials. An open goes only
// where the window itself sends a link, the system's browser; a page of Lazurio opens in the window.
const linkItems = (address: string): ReadonlyArray<ContextMenuItem> => {
  const destination = destinationOf(address)._tag;
  if (destination === "Lazurio") return [{ kind: "copyLink", address }];
  if (destination === "SystemBrowser") {
    return [
      { kind: "copyLink", address },
      { kind: "openLink", address },
    ];
  }
  return [];
};

// The items for one right-click: a field gets Cut, Copy, Paste and Select all, selected text Copy,
// a link Copy link address and, outside Lazurio, Open in the browser. Anything else gets none.
export const contextMenuItems = (place: ContextMenuPlace): ReadonlyArray<ContextMenuItem> => {
  const editing: ReadonlyArray<ContextMenuItem> = place.isEditable
    ? [
        { kind: "cut", enabled: place.editFlags.canCut },
        { kind: "copy", enabled: place.editFlags.canCopy },
        { kind: "paste", enabled: place.editFlags.canPaste },
        { kind: "separator" },
        { kind: "selectAll", enabled: place.editFlags.canSelectAll },
      ]
    : place.selectionText.trim() !== ""
      ? [{ kind: "copy", enabled: true }]
      : [];
  const links = place.linkURL === "" ? [] : linkItems(place.linkURL);
  if (editing.length > 0 && links.length > 0) return [...editing, { kind: "separator" }, ...links];
  return [...editing, ...links];
};

// Opens the menu for a right-click on `contents`, when it has any item.
export const popUp = (
  contents: Electron.WebContents,
  place: ContextMenuPlace,
  text: Text["contextMenu"],
  openExternally: (address: string) => void,
): void => {
  const items = contextMenuItems(place);
  if (items.length === 0) return;
  const template = items.map((item): Electron.MenuItemConstructorOptions => {
    switch (item.kind) {
      case "separator":
        return { type: "separator" };
      case "cut":
        return { label: text.cut, enabled: item.enabled, click: () => contents.cut() };
      case "copy":
        return { label: text.copy, enabled: item.enabled, click: () => contents.copy() };
      case "paste":
        return { label: text.paste, enabled: item.enabled, click: () => contents.paste() };
      case "selectAll":
        return { label: text.selectAll, enabled: item.enabled, click: () => contents.selectAll() };
      case "copyLink":
        return {
          label: text.copyLink,
          click: () => Electron.clipboard.writeText(item.address),
        };
      case "openLink":
        return { label: text.openInBrowser, click: () => openExternally(item.address) };
    }
  });
  Electron.Menu.buildFromTemplate(template).popup();
};
