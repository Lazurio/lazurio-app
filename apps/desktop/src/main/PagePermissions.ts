// What a page gets and what the app says about what it does not get (decision 0248: every
// permission is refused, Hardening.ts, with the clipboard's one exception, ADR 0001 point 4). A page
// that asked for the microphone gets an icon at its tab (variant B, prototypes-lazurio#179).
import { destinationOf } from "./Navigation.ts";

// How long after a person's click or key in a page it may write to the clipboard: the transient
// activation a browser gives a click.
export const CLIPBOARD_AFTER_INPUT_MS = 5_000;

// The one permission a page gets: a page of Lazurio, in a tab's main frame, may write text to the
// clipboard within CLIPBOARD_AFTER_INPUT_MS of a person's click or key in it, so its copy buttons
// work. Reading the clipboard, a page without such input, a subframe, a page outside Lazurio
// (ADR 0002 point 1) and every other permission stay refused.
export const mayWriteClipboard = (
  permission: string,
  page: {
    readonly address: string | undefined;
    readonly isMainFrame: boolean;
    // Milliseconds since the page's last click or key, none without one.
    readonly sinceInput: number | undefined;
  },
): boolean =>
  permission === "clipboard-sanitized-write" &&
  page.isMainFrame &&
  page.sinceInput !== undefined &&
  page.sinceInput >= 0 &&
  page.sinceInput <= CLIPBOARD_AFTER_INPUT_MS &&
  page.address !== undefined &&
  destinationOf(page.address)._tag === "Lazurio";

// Whether a refused request asked for the microphone: Electron's "media" with audio, alone or with
// video. A request for the camera alone, or for anything else, is not about the microphone. The
// details are Electron's, read without trusting their shape.
export const asksForMicrophone = (permission: string, details: object): boolean =>
  permission === "media" &&
  "mediaTypes" in details &&
  Array.isArray(details.mediaTypes) &&
  details.mediaTypes.includes("audio");
