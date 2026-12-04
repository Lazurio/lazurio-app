// @effect-diagnostics-next-line nodeBuiltinImport:off - The installer starts detached, as electron-updater starts it.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The downloaded installer's SHA-512, as electron-updater checks it.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Streams the installer for its hash.
import * as NodeFS from "node:fs";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { runsAtLeast } from "./UpdateChannel.ts";

// On Windows a ready update installs when the app starts, before any window, and a quit only quits
// (ADR 0005). The start runs the downloaded installer as electron-updater does, silent and with
// --force-run, and ends; the new version opens with a window, or hidden after a hidden start.

// `<userData>/update-ready.json`: the update electron-updater downloaded and verified, its file and
// that file's SHA-512 (base64, as in the release's latest.yml).
export const READY_FILE = "update-ready.json";
// `<userData>/start-install.json`: an install a start began, the versions it leaves and installs,
// when, and whether the new version opens hidden.
export const INSTALLING_FILE = "start-install.json";
// The installer takes about 15 seconds; a start of the old version this long after one began still
// finds it under way and ends without a window.
export const INSTALL_WITHIN_MS = 120_000;

export const Ready = Schema.Struct({
  version: Schema.String,
  file: Schema.String,
  sha512: Schema.String,
});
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
  // The installer this start runs; the app ends for it.
  | { readonly kind: "install"; readonly ready: Ready }
  // An install a start began is under way: this second start ends without a window.
  | { readonly kind: "wait" }
  // The new version runs after the install a start began; it opens hidden when that start was.
  | { readonly kind: "applied"; readonly hidden: boolean }
  // The install a start began did not apply: remembered once, so no later start tries it again.
  | { readonly kind: "not-applied"; readonly version: string }
  | { readonly kind: "start" };

// What a start does, from what the files say. A ready update installs only when its file checked
// out, it is not the version that runs, and no install of it failed before (notInstalled).
export const decide = (options: {
  readonly running: string;
  readonly now: number;
  readonly installing: Option.Option<Installing>;
  readonly ready: Option.Option<Ready>;
  readonly readyChecked: boolean;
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
  if (Option.isNone(options.ready) || !options.readyChecked) return { kind: "start" };
  const ready = options.ready.value;
  // Only a newer version: a note left from before a later install never takes the app back.
  if (runsAtLeast(options.running, ready.version)) return { kind: "start" };
  if (Option.isSome(options.notInstalled) && options.notInstalled.value === ready.version) {
    return { kind: "start" };
  }
  return { kind: "install", ready };
};

// The version of `<userData>/update-not-installed.json` (Updates.ts), the update that could not
// install: no start tries it again.
const decodeNotInstalled = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
);

export const encodeReady = (ready: Ready): string => JSON.stringify(ready);
export const encodeInstalling = (installing: Installing): string => JSON.stringify(installing);

// Whether the file has this SHA-512 (base64): a file that is missing or differs never runs.
export const fileHas = (file: string, sha512: string) =>
  Effect.callback<boolean>((resume) => {
    const hash = NodeCrypto.createHash("sha512");
    const stream = NodeFS.createReadStream(file);
    stream.on("error", () => resume(Effect.succeed(false)));
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resume(Effect.succeed(hash.digest("base64") === sha512)));
    return Effect.sync(() => stream.destroy());
  });

// Runs the installer detached and silent, with --force-run: electron-updater's own arguments
// (NsisUpdater.doInstall). Says whether it started.
const runInstaller = (file: string) =>
  Effect.callback<boolean>((resume) => {
    try {
      const child = NodeChildProcess.spawn(file, ["--updated", "/S", "--force-run"], {
        detached: true,
        stdio: "ignore",
      });
      child.once("error", () => resume(Effect.succeed(false)));
      child.once("spawn", () => {
        child.unref();
        resume(Effect.succeed(true));
      });
    } catch {
      resume(Effect.succeed(false));
    }
  });

// At a start on Windows, before any window: decides, and for an install notes it and starts the
// installer. Every file it no longer needs goes; a failed write only loses this attempt.
export const atStart = Effect.fn("StartInstall.atStart")(function* (options: {
  readonly readyPath: string;
  readonly installingPath: string;
  readonly running: string;
  readonly hidden: boolean;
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
  const readyChecked =
    Option.isNone(installing) &&
    Option.isSome(ready) &&
    !runsAtLeast(options.running, ready.value.version)
      ? yield* fileHas(ready.value.file, ready.value.sha512)
      : false;
  const now = yield* Clock.currentTimeMillis;
  const step = decide({
    running: options.running,
    now,
    installing,
    ready,
    readyChecked,
    notInstalled,
  });
  const remove = (path: string) => fileSystem.remove(path, { force: true }).pipe(Effect.ignore);
  switch (step.kind) {
    case "install": {
      yield* fileSystem
        .writeFileString(
          options.installingPath,
          encodeInstalling({
            from: options.running,
            to: step.ready.version,
            at: now,
            hidden: options.hidden,
          }),
        )
        .pipe(Effect.ignore);
      if (yield* runInstaller(step.ready.file)) return step;
      yield* remove(options.installingPath);
      return { kind: "not-applied", version: step.ready.version } satisfies StartStep;
    }
    case "wait":
      return step;
    case "applied":
    case "not-applied":
      yield* remove(options.installingPath);
      yield* remove(options.readyPath);
      return step;
    case "start":
      if (
        Option.isSome(ready) &&
        (runsAtLeast(options.running, ready.value.version) || !readyChecked)
      ) {
        yield* remove(options.readyPath);
      }
      return step;
  }
});
