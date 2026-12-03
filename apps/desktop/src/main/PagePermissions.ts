// What the app tells a person about a permission it refuses a page (decision 0248: every
// permission is refused, Hardening.ts). A page that asks for the microphone gets one sentence
// beside the tabs saying that Lazurio App gives this page none, once per tab, so the person does
// not look for it in settings that cannot change it.

// Whether a refused request asked for the microphone: Electron's "media" with audio, alone or with
// video. A request for the camera alone, or for anything else, is not about the microphone. The
// details are Electron's, read without trusting their shape.
export const asksForMicrophone = (permission: string, details: object): boolean =>
  permission === "media" &&
  "mediaTypes" in details &&
  Array.isArray(details.mediaTypes) &&
  details.mediaTypes.includes("audio");

// How long the sentence stays beside the tabs.
export const MICROPHONE_NOTE_MS = 15_000;

// The tabs that already got the sentence in this run of the app; nothing is kept beyond it.
// Whether this tab gets it now, and the tabs that got it after this request.
export const noteMicrophone = (
  noted: ReadonlySet<number>,
  tab: number,
): { readonly show: boolean; readonly noted: ReadonlySet<number> } =>
  noted.has(tab) ? { show: false, noted } : { show: true, noted: new Set([...noted, tab]) };
