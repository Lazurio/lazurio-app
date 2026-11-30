import type { DownloadNote } from "../shared/bridge.ts";

// Fills the strip's download sentence in one pass, so a name that contains "$&" or a folder named
// like "{name}" stays exactly as it is.
export const downloadSentence = (template: string, note: DownloadNote): string =>
  template.replace(/\{(folder|name)\}/gu, (_placeholder, key: string) =>
    key === "folder" ? note.folder : note.name,
  );
