import type { DevicePermissions } from "./bridge.ts";

// The one thing the Agent Desktop window asks for macOS's permissions (docs/adr/0006, point 6): the
// offer, Accessibility (no question from macOS), Screen Recording before and after macOS's own
// question, which it shows once ("questionShown": the window's ways are then a fallback), and done.
// The main process allows a restart only in "screen-asked".
export type PermissionStep =
  | { readonly action: "offer" }
  | { readonly action: "accessibility" }
  | { readonly action: "screen-ask" }
  | { readonly action: "screen-asked"; readonly questionShown: boolean }
  | { readonly action: "done" }
  | { readonly action: "none" };

export const permissionStep = (permissions: DevicePermissions): PermissionStep => {
  if (permissions.guide === "offer") return { action: "offer" };
  if (!permissions.accessibility) return { action: "accessibility" };
  if (!permissions.screen) {
    return permissions.screenAsked === "never"
      ? { action: "screen-ask" }
      : { action: "screen-asked", questionShown: permissions.screenAsked === "now" };
  }
  return permissions.guide === "done" ? { action: "done" } : { action: "none" };
};
