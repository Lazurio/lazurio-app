// What the app tells a person about a permission it refuses a page (decision 0248: every
// permission is refused, Hardening.ts). A page that asks for the microphone gets one sentence in a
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

// The sentences of one run of the app; nothing is kept beyond it. A tab whose page was refused in
// the background waits until it comes to the front, so no tab's sentence is spent unseen and no
// tab takes another's.
export interface MicrophoneNotes {
  // Tabs refused while in the background, whose sentence has not shown yet.
  readonly waiting: ReadonlySet<number>;
  // Tabs whose sentence has shown; they get no second one.
  readonly told: ReadonlySet<number>;
  // The tab whose sentence shows now, while it is in front.
  readonly showing: number | undefined;
}

export const noMicrophoneNotes: MicrophoneNotes = {
  waiting: new Set(),
  told: new Set(),
  showing: undefined,
};

const without = (tabs: ReadonlySet<number>, tab: number): ReadonlySet<number> =>
  new Set([...tabs].filter((other) => other !== tab));

// The tab's sentence shows now; the caller starts its timer.
const show = (notes: MicrophoneNotes, tab: number): MicrophoneNotes => ({
  waiting: without(notes.waiting, tab),
  told: new Set([...notes.told, tab]),
  showing: tab,
});

// A page in the tab was refused the microphone, with `active` in front.
export const microphoneRefused = (
  notes: MicrophoneNotes,
  tab: number,
  active: number | undefined,
): MicrophoneNotes => {
  if (notes.told.has(tab) || notes.waiting.has(tab)) return notes;
  if (tab === active) return show(notes, tab);
  return { ...notes, waiting: new Set([...notes.waiting, tab]) };
};

// A tab came to the front: its waiting sentence shows now.
export const tabActivated = (notes: MicrophoneNotes, active: number): MicrophoneNotes =>
  notes.waiting.has(active) ? show(notes, active) : notes;

// The tab's sentence has shown long enough.
export const noteExpired = (notes: MicrophoneNotes, tab: number): MicrophoneNotes =>
  notes.showing === tab ? { ...notes, showing: undefined } : notes;

// The tab closed: nothing of it waits or shows.
export const tabClosed = (notes: MicrophoneNotes, tab: number): MicrophoneNotes => ({
  waiting: without(notes.waiting, tab),
  told: notes.told,
  showing: notes.showing === tab ? undefined : notes.showing,
});

// Whether the strip shows the sentence: only its own tab in front.
export const showsMicrophoneNote = (notes: MicrophoneNotes, active: number | undefined): boolean =>
  notes.showing !== undefined && notes.showing === active;
