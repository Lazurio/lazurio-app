// End-to-end tests only: the main window's front tab (its second view) and the app's page in the
// page's place (its third view, the cover), read from the main process.
import type { ElectronApplication } from "playwright-core";

export interface CoverState {
  readonly remoteVisible: boolean;
  readonly coverVisible: boolean;
  readonly coverUrl: string;
}

// Resolves with the views once the cover is shown or hidden as wanted, and, when a problem is
// named, says that problem. What it reads changes only through a view's setVisible or the cover's
// navigation, so it looks again after each of them, also when the window shows a cover it has
// already loaded, which takes no load at all. No timer: nothing that changes it goes unseen.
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
    // Woken by any change; a look runs after the change's task, as one change may set both views.
    let wake = () => {};
    const changed = () => setImmediate(() => wake());
    const events = [
      [cover.webContents, "did-navigate"],
      [cover.webContents, "did-finish-load"],
      [cover.webContents, "did-stop-loading"],
      [cover.webContents, "did-fail-load"],
    ] as const;
    for (const [contents, event] of events) (contents as NodeJS.EventEmitter).on(event, changed);
    // The views' own setVisible, for as long as this waits; each view gets its prototype's back.
    for (const view of [remote, cover]) {
      const setVisible = view.setVisible.bind(view);
      view.setVisible = (visible: boolean) => {
        setVisible(visible);
        changed();
      };
    }
    try {
      let state = read();
      while (!fits(state)) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        state = read();
      }
      return state;
    } finally {
      for (const [contents, event] of events) (contents as NodeJS.EventEmitter).off(event, changed);
      for (const view of [remote, cover]) Reflect.deleteProperty(view, "setVisible");
    }
  }, wanted);
