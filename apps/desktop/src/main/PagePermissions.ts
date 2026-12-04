// The one permission a page gets (decision 0248: every permission is refused, Hardening.ts, with
// this exception, ADR 0001 point 4).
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
