import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// A start while the installer of a quit runs (Windows) would be closed by it: it asks the installer
// to open the app once it installed (build/installer.nsh, customInstall) and ends without a window.
// Without such a start the app stays closed after a quit (ADR 0005).

// `<userData>/quit-install.json`, written right before the installer of a quit starts: the version
// it leaves, the one it installs and when.
export const MARKER_FILE = "quit-install.json";
// `<userData>/reopen-after-update`, which the installer reads and removes at its end. The name is
// fixed in build/installer.nsh as well.
export const REOPEN_FILE = "reopen-after-update";
// The installer takes about 15 seconds; a start this long after the quit still counts as during it.
export const INSTALL_WITHIN_MS = 120_000;
// A request still there this long after it was made means the installer did not finish: the app
// then starts as usual instead of waiting for an install that will not open it.
export const REQUEST_STALE_MS = 30_000;

export const Marker = Schema.Struct({ from: Schema.String, to: Schema.String, at: Schema.Number });
export type Marker = typeof Marker.Type;
const decodeMarker = Schema.decodeUnknownOption(Schema.fromJsonString(Marker));

export const encodeMarker = (marker: Marker): string => JSON.stringify(marker);

// What a start does about a quit's install: asks the installer to open the app and ends, or starts
// as usual. A start of the version the install leaves, soon after the quit, is during the install;
// a second click then asks again. A stale request means the install did not finish.
export const decide = (options: {
  readonly marker: Option.Option<Marker>;
  readonly running: string;
  readonly now: number;
  // How long ago a request still there was made, none without one.
  readonly requestAge: Option.Option<number>;
}): "reopen-after-install" | "start" => {
  if (Option.isNone(options.marker)) return "start";
  if (Option.isSome(options.requestAge) && options.requestAge.value > REQUEST_STALE_MS) {
    return "start";
  }
  const { from, at } = options.marker.value;
  const since = options.now - at;
  return options.running === from && since >= 0 && since <= INSTALL_WITHIN_MS
    ? "reopen-after-install"
    : "start";
};

// At a start: either leaves the request for the installer and says so, or clears both files and
// lets the app start.
export const atStart = Effect.fn("QuitInstall.atStart")(function* (paths: {
  readonly marker: string;
  readonly reopen: string;
  readonly running: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const text = yield* fileSystem.readFileString(paths.marker).pipe(Effect.option);
  const marker = Option.flatMap(text, decodeMarker);
  const now = yield* Clock.currentTimeMillis;
  const requested = yield* fileSystem.stat(paths.reopen).pipe(Effect.option);
  const requestAge = Option.flatMap(requested, (info) =>
    Option.map(info.mtime, (made) => now - made.getTime()),
  );
  const decision = decide({ marker, running: paths.running, now, requestAge });
  if (decision === "reopen-after-install") {
    yield* fileSystem.writeFileString(paths.reopen, paths.running).pipe(Effect.ignore);
    return decision;
  }
  yield* fileSystem.remove(paths.marker, { force: true }).pipe(Effect.ignore);
  yield* fileSystem.remove(paths.reopen, { force: true }).pipe(Effect.ignore);
  return decision;
});
