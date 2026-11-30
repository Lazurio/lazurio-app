import type { DownloadNote } from "../shared/bridge.ts";

// A download a page of Lazurio starts keeps Electron's own Save dialog, which never writes over a
// file without asking. Around it: a tab a page opened that turned into the download closes, so no
// empty tab stays, and one sentence beside the tabs says where the file goes and that it is there.

// A tab as a download sees it: whether a page opened it, and whether it ever showed a page.
export interface DownloadTab {
  readonly fromPage: boolean;
  readonly shown: boolean;
}

export const closesTab = (tab: DownloadTab | undefined): boolean =>
  tab !== undefined && tab.fromPage && !tab.shown;

// Electron's states of a download (DownloadItem): under way, or how it ended.
export type DownloadState = "progressing" | "completed" | "cancelled" | "interrupted";

// How long the sentence stays once the download ended.
export const NOTE_AFTER_END_MS = 8_000;

// The folder's own name of a path the Save dialog gave, on either system's separators.
const folderOf = (savePath: string): string => {
  const parts = savePath.split(/[\\/]+/u).filter((part) => part !== "");
  return parts.length < 2 ? "" : (parts[parts.length - 2] ?? "");
};

// The sentence for a download's state; none before a folder was chosen and none after a cancel.
export const noteOf = (
  state: DownloadState,
  name: string,
  savePath: string,
): DownloadNote | undefined => {
  if (state === "cancelled" || savePath === "") return undefined;
  const folder = folderOf(savePath);
  if (state === "progressing") return { phase: "saving", name, folder };
  if (state === "completed") return { phase: "saved", name, folder };
  return { phase: "failed", name, folder };
};
