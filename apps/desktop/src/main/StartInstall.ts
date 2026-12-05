import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { applyChannel, ElectronUpdater } from "./ElectronUpdater.ts";
import { isOffered, runsAtLeast, settingsFrom } from "./UpdateChannel.ts";

// On Windows a ready update installs when the app starts, before any window, and a quit only quits
// (ADR 0005). The start installs only through electron-updater, as the window's Restart does: what
// it runs is what electron-updater checked, and the new version opens with a window, or hidden
// after a hidden start.

// `<userData>/update-ready.json`: the version electron-updater downloaded. Only a hint that a start
// should ask electron-updater; nothing in it is trusted, and nothing in it is run.
export const READY_FILE = "update-ready.json";
// `<userData>/start-install.json`: an install a start began, the versions it leaves and installs,
// when, and whether the new version opens hidden.
export const INSTALLING_FILE = "start-install.json";
// The installer takes about 15 seconds; a start of the old version this long after one began still
// finds it under way and ends without a window.
export const INSTALL_WITHIN_MS = 120_000;
// How long a start waits for electron-updater's answer before it opens as usual: a look at the feed
// and the hash of the cached file. A download it starts goes on, and the app takes it later.
export const ASK_WITHIN = Duration.seconds(15);

export const Ready = Schema.Struct({ version: Schema.String });
export type Ready = typeof Ready.Type;
const decodeReady = Schema.decodeUnknownOption(Schema.fromJsonString(Ready));

export const Installing = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  at: Schema.Number,
  hidden: Schema.Boolean,
});
export type Installing = typeof Installing.Type;
const decodeInstalling = Schema.decodeUnknownOption(Schema.fromJsonString(Installing));

export type StartStep =
  // A newer update was downloaded: the start asks electron-updater for it once the app is ready.
  | { readonly kind: "ask"; readonly version: string }
  // An install a start began is under way: this second start ends without a window.
  | { readonly kind: "wait" }
  // The new version runs after the install a start began; it opens hidden when that start was.
  | { readonly kind: "applied"; readonly hidden: boolean }
  // The install a start began did not apply: remembered once, so no later start tries it again.
  | { readonly kind: "not-applied"; readonly version: string }
  | { readonly kind: "start" };

// What a start does, from what the files say. It asks for a ready update only when that is not the
// version that runs and no install of it failed before (notInstalled).
export const decide = (options: {
  readonly running: string;
  readonly now: number;
  readonly installing: Option.Option<Installing>;
  readonly ready: Option.Option<Ready>;
  readonly notInstalled: Option.Option<string>;
}): StartStep => {
  if (Option.isSome(options.installing)) {
    const { from, to, at, hidden } = options.installing.value;
    if (options.running === to) return { kind: "applied", hidden };
    const since = options.now - at;
    if (options.running === from && since >= 0 && since <= INSTALL_WITHIN_MS) {
      return { kind: "wait" };
    }
    return { kind: "not-applied", version: to };
  }
  if (Option.isNone(options.ready)) return { kind: "start" };
  const { version } = options.ready.value;
  // Only a newer version: a note left from before a later install never takes the app back.
  if (runsAtLeast(options.running, version)) return { kind: "start" };
  if (Option.isSome(options.notInstalled) && options.notInstalled.value === version) {
    return { kind: "start" };
  }
  return { kind: "ask", version };
};

// The version of `<userData>/update-not-installed.json` (Updates.ts), the update that could not
// install: no start tries it again.
const decodeNotInstalled = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
);
const decodeVersion = Schema.decodeUnknownOption(Schema.Struct({ version: Schema.String }));

export const encodeReady = (ready: Ready): string => JSON.stringify(ready);
export const encodeInstalling = (installing: Installing): string => JSON.stringify(installing);

// At a start on Windows, before the app is ready: decides from the files alone, so a second start
// during an install ends at once. Every file it no longer needs goes.
export const beforeReady = Effect.fn("StartInstall.beforeReady")(function* (options: {
  readonly readyPath: string;
  readonly installingPath: string;
  readonly running: string;
  readonly notInstalledPath: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const read = (path: string) => fileSystem.readFileString(path).pipe(Effect.option);
  const notInstalled = Option.map(
    Option.flatMap(yield* read(options.notInstalledPath), decodeNotInstalled),
    ({ version }) => version,
  );
  const installing = Option.flatMap(yield* read(options.installingPath), decodeInstalling);
  const ready = Option.flatMap(yield* read(options.readyPath), decodeReady);
  const step = decide({
    running: options.running,
    now: yield* Clock.currentTimeMillis,
    installing,
    ready,
    notInstalled,
  });
  const remove = (path: string) => fileSystem.remove(path, { force: true }).pipe(Effect.ignore);
  if (step.kind === "applied" || step.kind === "not-applied") {
    yield* remove(options.installingPath);
    yield* remove(options.readyPath);
  }
  if (step.kind === "start" && Option.isSome(ready)) yield* remove(options.readyPath);
  return step;
});

// electron-updater's answer for the noted version: downloaded (its file checked), another version or
// none on the channel's feed, or no answer (offline, a failure, too slow).
type Answer =
  | { readonly kind: "downloaded" }
  | { readonly kind: "other" }
  | { readonly kind: "no-answer" };

// Asks electron-updater, set up as the app sets it (Updates.ts). It takes a cached file only when its
// SHA-512 is the one the channel's fresh feed names, and downloads any other again with the
// publisher check of every download (electron-updater 6.8.9, DownloadedUpdateHelper, NsisUpdater).
// A newer version than the noted one is left to the app.
const ask = (version: string, channel: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const updater = yield* ElectronUpdater;
      const services = yield* Effect.context<never>();
      const answer = Deferred.makeUnsafe<Answer>();
      const settle = (value: Answer) => {
        Deferred.doneUnsafe(answer, Effect.succeed(value));
      };
      const isNoted = (info: unknown) =>
        Option.exists(decodeVersion(info), (found) => found.version === version);
      yield* updater.setAutoDownload(false);
      yield* updater.setAutoInstallOnAppQuit(false);
      yield* applyChannel(updater, channel);
      yield* updater.on("update-available", (info) => {
        if (!isNoted(info)) return settle({ kind: "other" });
        Effect.runForkWith(services)(
          updater.downloadUpdate.pipe(
            Effect.catch(() => Effect.sync(() => settle({ kind: "no-answer" }))),
          ),
        );
      });
      yield* updater.on("update-not-available", () => settle({ kind: "other" }));
      yield* updater.on("update-downloaded", (info) =>
        settle(isNoted(info) ? { kind: "downloaded" } : { kind: "other" }),
      );
      yield* updater.on("error", () => settle({ kind: "no-answer" }));
      yield* updater.checkForUpdates.pipe(
        Effect.catch(() => Effect.sync(() => settle({ kind: "no-answer" }))),
        Effect.forkScoped,
      );
      return yield* Deferred.await(answer).pipe(
        Effect.timeoutOrElse({
          duration: ASK_WITHIN,
          orElse: () => Effect.succeed<Answer>({ kind: "no-answer" }),
        }),
      );
    }),
  );

type InstallStep =
  // electron-updater started the installer; the app ends for it.
  | { readonly kind: "install" }
  // The start opens as usual: no checked update, no note of the install, or its installer did not
  // start.
  | {
      readonly kind: "start";
      readonly reason: "no-answer" | "other" | "no-marker" | "not-started";
    };

// Once the app is ready, before any helper or window: when electron-updater holds the noted update,
// notes the install and has electron-updater start it, silent with --force-run, as Restart does.
// One attempt per version: an attempt, or another version on the feed, drops the hint; without an
// answer it stays for the next start.
export const whenReady = Effect.fn("StartInstall.whenReady")(function* (options: {
  readonly version: string;
  readonly readyPath: string;
  readonly installingPath: string;
  readonly settingsPath: string;
  readonly running: string;
  readonly hidden: boolean;
  // A start the person sees: the note for the installer's own window, which says the same as the
  // app's window "updating" once the installer closes the app (build/installer.nsh).
  readonly installerNote?: { readonly path: string; readonly content: Uint8Array };
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const updater = yield* ElectronUpdater;
  const remove = (path: string) => fileSystem.remove(path, { force: true }).pipe(Effect.ignore);
  const { channel } = settingsFrom(
    yield* fileSystem.readFileString(options.settingsPath).pipe(Effect.option),
    options.running,
  );
  // A version outside the person's channel now (a nightly noted before a switch to stable) never
  // installs, and electron-updater is not asked.
  if (!isOffered({ running: options.running, offered: options.version, channel })) {
    yield* remove(options.readyPath);
    return { kind: "start", reason: "other" } satisfies InstallStep;
  }
  const answer = yield* ask(options.version, channel);
  if (answer.kind === "no-answer")
    return { kind: "start", reason: "no-answer" } satisfies InstallStep;
  yield* remove(options.readyPath);
  if (answer.kind === "other") return { kind: "start", reason: "other" } satisfies InstallStep;
  // The installer starts only once its note is written: without it the next start could neither
  // tell the install applied nor keep a hidden start hidden.
  const noted = yield* fileSystem
    .writeFileString(
      options.installingPath,
      encodeInstalling({
        from: options.running,
        to: options.version,
        at: yield* Clock.currentTimeMillis,
        hidden: options.hidden,
      }),
    )
    .pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  if (!noted) {
    yield* remove(options.installingPath);
    return { kind: "start", reason: "no-marker" } satisfies InstallStep;
  }
  // Without the note the installer only shows nothing, as before.
  const note = options.installerNote;
  if (note !== undefined) {
    yield* fileSystem.writeFile(note.path, note.content).pipe(Effect.ignore);
  }
  const started = yield* updater.install({ isSilent: true, isForceRunAfter: true }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (started) return { kind: "install" } satisfies InstallStep;
  yield* remove(options.installingPath);
  if (note !== undefined) yield* remove(note.path);
  return { kind: "start", reason: "not-started" } satisfies InstallStep;
});
