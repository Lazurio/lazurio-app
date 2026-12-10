// End-to-end tests only: the main window's front tab (its second view) and the app's page in the
// page's place (its third view, the cover), read from the main process.
import type { ElectronApplication } from "playwright-core";

export interface CoverState {
  readonly remoteVisible: boolean;
  readonly coverVisible: boolean;
  readonly coverUrl: string;
}

// Resolves with the views once the cover is shown or hidden as wanted, and, when a problem is
// named, says that problem. The window shows the cover only once its load has settled, which may
// be at the cover's did-stop-loading after its did-finish-load, so every event that can change
// what shows is a reason to look again: none of them is missed between two looks.
export const coverIs = (
  app: ElectronApplication,
  wanted: { readonly visible: boolean; readonly problem?: string },
): Promise<CoverState> =>
  app.evaluate(async ({ BaseWindow }, want) => {
    const views = BaseWindow.getAllWindows()[0]?.contentView.children ?? [];
    const remote = views[1] as Electron.WebContentsView | undefined;
    const cover = views[2] as Electron.WebContentsView | undefined;
    if (remote === undefined || cover === undefined) throw new Error("no remote or cover view");
    const read = () => ({
      remoteVisible: remote.getVisible(),
      coverVisible: cover.getVisible(),
      coverUrl: cover.webContents.getURL(),
    });
    const fits = (state: ReturnType<typeof read>) =>
      state.coverVisible === want.visible &&
      (want.problem === undefined || state.coverUrl.includes(`problem=${want.problem}`));
    const events = [
      [cover.webContents, "did-finish-load"],
      [cover.webContents, "did-stop-loading"],
      [cover.webContents, "did-fail-load"],
      [remote.webContents, "did-navigate"],
      [remote.webContents, "did-fail-load"],
      [remote.webContents, "did-stop-loading"],
    ] as const;
    let state = read();
    while (!fits(state)) {
      await new Promise<void>((resolve) => {
        // After the event's own listeners and the promises they settle, such as loadURL's.
        const next = () => {
          for (const [contents, event] of events)
            (contents as NodeJS.EventEmitter).off(event, next);
          setImmediate(resolve);
        };
        for (const [contents, event] of events) (contents as NodeJS.EventEmitter).on(event, next);
      });
      state = read();
    }
    return state;
  }, wanted);
