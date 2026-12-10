import * as Effect from "effect/Effect";

import * as Electron from "electron";

import type { TrayText } from "../ui/messages.ts";
import { trayMenu, trayTooltip } from "./Lifecycle.ts";
import { paintDot } from "./trayDot.ts";

// The app's icon in the notification area (Windows and Linux) for as long as the scope lives:
// the tooltip names the app, its menu opens the window or quits, and a click or double-click shows
// the window. Quit is app.quit(), so it goes through the app's before-quit like any other quit.

export interface TrayOptions {
  readonly text: TrayText;
  readonly show: () => void;
  readonly showStatus: () => void;
  readonly checkUpdates: () => void;
  readonly agentDesktop: () => void;
  readonly stopAgent: () => void;
  readonly quit: () => void;
  // Whether an agent works now and the version of a ready update, and every change of them: the
  // menu and tooltip follow them.
  readonly agentWorking: () => boolean;
  readonly readyVersion: () => string | null;
  readonly changes: (listener: () => void) => () => void;
  // Each menu the tray shows, for the end-to-end tests.
  readonly menuBuilt: (menu: Electron.Menu) => void;
  // Lazurio's own icon (build/icon.png, packaged under resources/icons), and each image the tray
  // shows, for the end-to-end tests.
  readonly iconPath: string;
  readonly iconShown: (image: Electron.NativeImage) => void;
}

// Lazurio's icon at the notification area's size, 16 pixels, and 32 for a display scaled 200 %.
// Not the executable's icon: on Windows app.getFileIcon gives the generic icon of an .exe (#80).
// Where the file is missing, the image is empty and the tray still works.
const TRAY_SIZES: ReadonlyArray<{ readonly scaleFactor: number; readonly size: number }> = [
  { scaleFactor: 1, size: 16 },
  { scaleFactor: 1.5, size: 24 },
  { scaleFactor: 2, size: 32 },
];

const trayIcon = (iconPath: string, dot: boolean): Electron.NativeImage => {
  const source = Electron.nativeImage.createFromPath(iconPath);
  if (source.isEmpty()) return source;
  const image = Electron.nativeImage.createEmpty();
  for (const { scaleFactor, size } of TRAY_SIZES) {
    const resized = source.resize({ width: size, height: size, quality: "best" });
    const bitmap = resized.toBitmap();
    if (dot) paintDot(bitmap, size);
    image.addRepresentation({
      scaleFactor,
      width: size,
      height: size,
      buffer: Electron.nativeImage.createFromBitmap(bitmap, { width: size, height: size }).toPNG(),
    });
  }
  return image;
};

export const serve = Effect.fn("Tray.serve")(function* (options: TrayOptions) {
  const icon = trayIcon(options.iconPath, false);
  const working = trayIcon(options.iconPath, true);
  options.iconShown(icon);
  yield* Effect.logInfo("tray icon", { empty: icon.isEmpty(), scales: icon.getScaleFactors() });
  const tray = yield* Effect.acquireRelease(
    Effect.sync(() => new Electron.Tray(icon)),
    (tray) =>
      Effect.sync(() => {
        if (!tray.isDestroyed()) tray.destroy();
      }),
  );
  let shown: { readonly working: boolean; readonly ready: string | null } | undefined;
  const update = () => {
    const agent = options.agentWorking();
    const ready = options.readyVersion();
    if ((shown?.working === agent && shown.ready === ready) || tray.isDestroyed()) return;
    // The dot comes and goes with the strip's label "Agent working" (the same agentWorking).
    if ((shown?.working ?? false) !== agent) {
      const image = agent ? working : icon;
      tray.setImage(image);
      options.iconShown(image);
    }
    shown = { working: agent, ready };
    tray.setToolTip(trayTooltip(options.text, agent));
    const menu = Electron.Menu.buildFromTemplate(
      trayMenu(options.text, options, agent, ready).map((item) => ({
        label: item.label,
        click: item.click,
      })),
    );
    tray.setContextMenu(menu);
    options.menuBuilt(menu);
  };
  update();
  yield* Effect.acquireRelease(
    Effect.sync(() => options.changes(update)),
    (stop) => Effect.sync(stop),
  );
  tray.on("click", options.show);
  tray.on("double-click", options.show);
});
