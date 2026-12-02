import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { channelOfVersion } from "./UpdateChannel.ts";

// The install of a ready update on Windows while nobody uses the app (docs/adr/0005, point 5): a
// person who leaves Agent Desktop's switch on and never quits the app gets updates too. Matěj
// asked for it on 2026-12-02: "Lazurio App na Windows: aktualizovat se má sama v klidu, ano."

// How long the computer must be without input before the app installs by itself. A guess from the
// review of 2026-11-29, not a measured limit.
export const QUIET_INSTALL_IDLE_SECONDS = 30 * 60;

// How often the app looks whether it may install.
export const QUIET_CHECK_EVERY = "1 minute";

// For the trial on a notebook only: a nightly build takes its idle time in seconds from this
// variable, so the trial needs no half-hour wait. A stable build ignores it.
export const TRIAL_IDLE_VARIABLE = "LAZURIO_QUIET_INSTALL_IDLE_SECONDS";

export const idleThreshold = (appVersion: string, trialValue: string | undefined): number => {
  if (channelOfVersion(appVersion) !== "nightly" || trialValue === undefined) {
    return QUIET_INSTALL_IDLE_SECONDS;
  }
  const seconds = /^\d{1,6}$/u.test(trialValue) ? Number(trialValue) : 0;
  return seconds >= 1 ? seconds : QUIET_INSTALL_IDLE_SECONDS;
};

export interface QuietConditions {
  readonly platform: string;
  // The version of the ready update, if one is.
  readonly ready: Option.Option<string>;
  // A quit leaves this update alone: it could not install before (Updates.leftForPerson).
  readonly leftForPerson: boolean;
  // A quiet install of this version already ran in this run of the app.
  readonly tried: boolean;
  // The main window and Agent Desktop's window are both hidden.
  readonly windowsHidden: boolean;
  // Electron's powerMonitor: the state for the threshold, and the seconds without input.
  readonly idleState: "active" | "idle" | "locked" | "unknown";
  readonly idleSeconds: number;
  readonly threshold: number;
}

// Whether nobody uses the app: its windows hidden and no input for the threshold. The install asks
// it again once it holds the computer, right before it stops anything, as the person may be back.
export const stillCalm = (
  calm: Pick<QuietConditions, "windowsHidden" | "idleState" | "idleSeconds" | "threshold">,
): boolean =>
  calm.windowsHidden &&
  (calm.idleState === "idle" || calm.idleState === "locked") &&
  calm.idleSeconds >= calm.threshold;

// Whether the app may install the ready update now. Whether an agent works is not decided here:
// the install asks the Device helper's lock once, and on a busy computer the update stays ready.
export const mayInstallQuietly = (conditions: QuietConditions): boolean =>
  conditions.platform === "win32" &&
  Option.isSome(conditions.ready) &&
  !conditions.leftForPerson &&
  !conditions.tried &&
  stillCalm(conditions);

// `<userData>/quiet-install.json`, written right before a quiet install: the version it leaves and
// the one it installs. The next start, which the installer opens with `--updated`, stays hidden
// for it and says whether the install applied.
export const MARKER_FILE = "quiet-install.json";

export const Marker = Schema.Struct({ from: Schema.String, to: Schema.String });
export type Marker = typeof Marker.Type;
const decodeMarker = Schema.decodeUnknownOption(Schema.fromJsonString(Marker));

export const encodeMarker = (marker: Marker): string => JSON.stringify(marker);

// The marker of a quiet install before this start, read once and removed.
export const takeMarker = Effect.fn("QuietInstall.takeMarker")(function* (markerPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const text = yield* fileSystem.readFileString(markerPath).pipe(Effect.option);
  if (Option.isNone(text)) return Option.none<Marker>();
  yield* fileSystem.remove(markerPath, { force: true }).pipe(Effect.ignore);
  return decodeMarker(text.value);
});

// Whether the version that runs now is the one the quiet install brought.
export const applied = (marker: Marker, running: string): boolean => running === marker.to;
