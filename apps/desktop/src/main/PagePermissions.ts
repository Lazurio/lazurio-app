import { destinationOf } from "./Navigation.ts";

// Which permission a page gets, and what the app tells a person about one it refuses (decision
// 0248: every permission is refused, Hardening.ts, with one exception below).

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

// A page that asks for the microphone gets one sentence in a
// row under the tabs saying that Lazurio App gives this page none, once per tab, so the person does
// not look for it in settings that cannot change it.

// Whether a refused request asked for the microphone: Electron's "media" with audio, alone or with
// video. A request for the camera alone, or for anything else, is not about the microphone. The
// details are Electron's, read without trusting their shape.
export const asksForMicrophone = (permission: string, details: object): boolean =>
  permission === "media" &&
  "mediaTypes" in details &&
  Array.isArray(details.mediaTypes) &&
  details.mediaTypes.includes("audio");

// How long the sentence stays once its tab is in front.
export const MICROPHONE_NOTE_MS = 15_000;

// The narrowest page the sentence counts as seen beside: the longest sentence (en, about 160
// characters at 12 pixels, with the row's 12-pixel padding on each side) fits within the row's three
// lines from here, with room for a wider font. A narrower page, the status column beside it
// included, leaves the sentence waiting.
const MICROPHONE_NOTE_MIN_WIDTH = 480;

// The strip's height with the sentence's row: the tabs' 40 pixels and the row's 56 (MainWindow.ts,
// styles.css). A window with less room below its top bar leaves the sentence waiting.
export const TAB_STRIP_HEIGHT = 40;
export const MICROPHONE_ROW_HEIGHT = 56;

// Whether the whole row can show: a page at least MICROPHONE_NOTE_MIN_WIDTH wide, and room below the
// top bar for the tabs and the whole row.
export const roomForMicrophoneNote = (room: {
  readonly pageWidth: number;
  readonly heightBelowBar: number;
}): boolean =>
  room.pageWidth >= MICROPHONE_NOTE_MIN_WIDTH &&
  room.heightBelowBar >= TAB_STRIP_HEIGHT + MICROPHONE_ROW_HEIGHT;

// The sentences of one run of the app; nothing is kept beyond it. A sentence counts as told only
// once it has shown for its whole time; until then it waits for its tab to be in front in a window
// the person sees, with room for the page. So no sentence is spent unseen, and no tab takes
// another's.
export interface MicrophoneNotes {
  // Tabs whose sentence waits to show.
  readonly waiting: ReadonlySet<number>;
  // Tabs whose sentence has shown for its whole time; they get no second one.
  readonly told: ReadonlySet<number>;
  // The tab whose sentence shows now; the caller runs its timer.
  readonly showing: number | undefined;
}

export const noMicrophoneNotes: MicrophoneNotes = {
  waiting: new Set(),
  told: new Set(),
  showing: undefined,
};

const without = (tabs: ReadonlySet<number>, tab: number): ReadonlySet<number> =>
  new Set([...tabs].filter((other) => other !== tab));

const withTab = (tabs: ReadonlySet<number>, tab: number): ReadonlySet<number> =>
  new Set([...tabs, tab]);

// The sentences after what the person can see changed. `seen` is the tab in front when the window is
// visible, not minimized and the page has room for the sentence (roomForMicrophoneNote); none
// otherwise. A sentence that shows but can no
// longer be seen waits again; the seen tab's waiting sentence shows.
export const settleMicrophoneNotes = (
  notes: MicrophoneNotes,
  seen: number | undefined,
): MicrophoneNotes => {
  let next = notes;
  if (next.showing !== undefined && next.showing !== seen) {
    next = { ...next, waiting: withTab(next.waiting, next.showing), showing: undefined };
  }
  if (seen !== undefined && next.showing === undefined && next.waiting.has(seen)) {
    next = { ...next, waiting: without(next.waiting, seen), showing: seen };
  }
  return next;
};

// A page in the tab was refused the microphone, with `seen` as in settleMicrophoneNotes.
export const microphoneRefused = (
  notes: MicrophoneNotes,
  tab: number,
  seen: number | undefined,
): MicrophoneNotes => {
  if (notes.told.has(tab) || notes.waiting.has(tab) || notes.showing === tab) return notes;
  return settleMicrophoneNotes({ ...notes, waiting: withTab(notes.waiting, tab) }, seen);
};

// The tab's sentence has shown for its whole time: it is told.
export const noteExpired = (notes: MicrophoneNotes, tab: number): MicrophoneNotes =>
  notes.showing === tab ? { ...notes, told: withTab(notes.told, tab), showing: undefined } : notes;

// The tab closed: nothing of it waits or shows.
export const tabClosed = (notes: MicrophoneNotes, tab: number): MicrophoneNotes => ({
  waiting: without(notes.waiting, tab),
  told: notes.told,
  showing: notes.showing === tab ? undefined : notes.showing,
});

// Whether the strip shows the sentence now.
export const showsMicrophoneNote = (notes: MicrophoneNotes): boolean => notes.showing !== undefined;
