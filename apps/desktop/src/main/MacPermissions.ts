import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type {
  DevicePermissionKind,
  DevicePermissions,
  PermissionGuideAnswer,
} from "../shared/bridge.ts";
import { permissionStep } from "../shared/macPermissions.ts";

// macOS's permissions for Agent Desktop (docs/adr/0006, point 6): a switch goes on only with both,
// and the window leads through them (shared/macPermissions.ts) from the first start, a refused
// switch, or a guide started before a restart. Off macOS nothing is read. Without Electron.

// The panes of System Settings, and no other address: the window sends only the kind.
const SETTINGS_PANES: Readonly<Record<DevicePermissionKind, string>> = {
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
};

// The window's argument for openPermissionSettings: a kind, and nothing else.
export const decodeKind = Schema.decodeUnknownEffect(Schema.Literals(["accessibility", "screen"]));

// The window's argument for answerPermissionGuide.
export const decodeAnswer = Schema.decodeUnknownEffect(Schema.Literals(["start", "later", "done"]));

// What the app keeps across starts, in `<userData>/permission-guide.json`: the person's answer to
// the guide, whether macOS was asked for Screen Recording, which asks its question only once, and
// whether the guide's own capture went through.
export const GuideRecord = Schema.Struct({
  answer: Schema.optional(Schema.Literals(["later", "started", "finished"])),
  screenAsked: Schema.optional(Schema.Boolean),
  captureChecked: Schema.optional(Schema.Boolean),
});
export type GuideRecord = typeof GuideRecord.Type;

export interface GuideStore {
  readonly read: Effect.Effect<GuideRecord>;
  readonly write: (record: GuideRecord) => Effect.Effect<void>;
}

const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(GuideRecord));

// The record in a file. One that cannot be read or decoded is no answer yet; one that cannot be
// written leaves the answer for this run only.
export const fileStore = (fileSystem: FileSystem.FileSystem, file: string): GuideStore => ({
  read: fileSystem.readFileString(file).pipe(
    Effect.flatMap(decodeRecord),
    Effect.orElseSucceed((): GuideRecord => ({})),
  ),
  write: (record) =>
    fileSystem
      .writeFileString(file, JSON.stringify(record))
      .pipe(
        Effect.catch((error) => Effect.logWarning("the permission guide was not saved", error)),
      ),
});

// The guide's capture on a Mac: the system's screencapture, as the engine's screenshot runs it, of a
// 2-point square into a temporary folder that goes with the capture. macOS may first ask whether the
// app may record the screen directly, and screencapture waits for the answer, at most three minutes.
// Only whether it went through comes back.
const SCREENCAPTURE = "/usr/sbin/screencapture";
export const screenCaptureOnce = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(yield* fileSystem.makeTempDirectoryScoped(), "capture.png");
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(SCREENCAPTURE, ["-x", "-t", "png", "-R0,0,2,2", file], {
      stdin: "ignore",
      stderr: "ignore",
    }),
  );
  if (Number(yield* child.exitCode) !== 0) return false;
  return Number((yield* fileSystem.stat(file)).size) > 0;
}).pipe(
  Effect.scoped,
  Effect.timeoutOption("3 minutes"),
  Effect.map(Option.getOrElse(() => false)),
  Effect.orElseSucceed(() => false),
);

export class MacPermissionsError extends Schema.TaggedError<MacPermissionsError>()(
  "MacPermissionsError",
  {
    // not-mac: this is no Mac; not-offered: the window offers no restart now; not-opened: System
    // Settings did not open.
    problem: Schema.Literals(["not-mac", "not-offered", "not-opened"]),
  },
) {
  override get message(): string {
    return `macOS's permissions: ${this.problem}`;
  }
}

// What macOS answers and does.
export interface PermissionSystem {
  // Asks nothing. Reading Accessibility lists the app under it, switched off.
  readonly read: Effect.Effect<{ readonly accessibility: boolean; readonly screen: boolean }>;
  // Puts the app into the permission's list in System Settings without capturing anything: for
  // Accessibility with no question, for Screen Recording with macOS's own question the first time.
  readonly enlist: (kind: DevicePermissionKind) => Effect.Effect<void>;
  readonly openPane: (address: string) => Effect.Effect<void, MacPermissionsError>;
  // Starts the app again: the app quits its own way, as with Quit in the tray.
  readonly restart: Effect.Effect<void>;
  // One small capture of the screen in a process of the app's own, as the engine's screenshot
  // runs: macOS may ask first whether the app may record the screen directly, and the capture
  // waits for that answer. Whether it went through; nothing of the image is kept.
  readonly captureOnce: Effect.Effect<boolean>;
}

export interface MacPermissions {
  // Whether a switch may go on now. Always off macOS; on a Mac only with both allowed, and when one
  // is missing the window shows the steps from then on.
  readonly allowSwitch: Effect.Effect<boolean>;
  // For the window: only on a Mac, while the guide or a step shows.
  readonly current: () => DevicePermissions | undefined;
  readonly subscribe: (listener: () => void) => () => void;
  // Reads both again while the window shows them; the window's focus and a timer call it.
  readonly refresh: Effect.Effect<void>;
  // Whether the Agent Desktop window opens at the start: for the first start's offer, and for a
  // guide the person started before a restart.
  readonly opensAtStart: boolean;
  readonly answer: (answer: PermissionGuideAnswer) => Effect.Effect<void, MacPermissionsError>;
  readonly openSettings: (kind: DevicePermissionKind) => Effect.Effect<void, MacPermissionsError>;
  readonly askScreen: Effect.Effect<void, MacPermissionsError>;
  // The guide's last step, once both are allowed: one capture, and done once it went through.
  readonly checkCapture: Effect.Effect<void, MacPermissionsError>;
  readonly restartApp: Effect.Effect<void, MacPermissionsError>;
}

export const make = Effect.fn("MacPermissions.make")(function* (options: {
  readonly platform: string;
  readonly system: PermissionSystem;
  readonly store: GuideStore;
  // Whether the first start offers the guide; without it the steps show only after a switch.
  readonly offer: boolean;
}) {
  const { platform, system, store } = options;
  const mac = platform === "darwin";
  const listeners = new Set<() => void>();
  let record: GuideRecord = mac ? yield* store.read : {};
  // Set by a click on a switch that found a permission missing.
  let asked = false;
  // Screen Recording was asked for in this run, so macOS's question may be on the screen.
  let screenAskedNow = false;
  let allowed = { accessibility: false, screen: false };
  // The guide's capture in this run: waiting for it, or it did not go through.
  let capture: "idle" | "checking" | "failed" = "idle";
  const missing = () => !allowed.accessibility || !allowed.screen;
  const offered = () => options.offer && record.answer === undefined && !asked && missing();
  const stepsShown = () => missing() && (asked || record.answer === "started");
  const doneShown = () => !missing() && record.answer === "started";
  const shown = () => mac && (offered() || stepsShown() || doneShown());
  const changed = () => {
    for (const listener of listeners) listener();
  };
  // Reads both and tells the window when something changed.
  const read = Effect.gen(function* () {
    const now = yield* system.read;
    if (now.accessibility === allowed.accessibility && now.screen === allowed.screen) return;
    allowed = now;
    changed();
  });
  // A change shows only once it is on disk, or its write failed: neither current() nor the window
  // sees an answer that a quit right after it could still lose. One write at a time, each on the
  // record the one before left, so no change is lost to another.
  const saving = yield* Semaphore.make(1);
  const keep = (update: (saved: GuideRecord) => GuideRecord) =>
    saving.withPermits(1)(
      Effect.suspend(() => {
        const next = update(record);
        return store.write(next).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              record = next;
              changed();
            }),
          ),
        );
      }),
    );
  const current = (): DevicePermissions | undefined =>
    shown()
      ? {
          ...allowed,
          screenAsked: screenAskedNow ? "now" : record.screenAsked === true ? "before" : "never",
          capture:
            record.captureChecked === true ? "allowed" : capture === "idle" ? "unchecked" : capture,
          guide: offered() ? "offer" : doneShown() ? "done" : "steps",
        }
      : undefined;
  const screenAsked = Effect.suspend(() => {
    if (screenAskedNow) return Effect.void;
    screenAskedNow = true;
    return keep((saved) => ({ ...saved, screenAsked: true }));
  });
  const notMac = new MacPermissionsError({ problem: "not-mac" });

  // A start that may show the guide reads both first, so the offer knows what is missing.
  if (mac && (options.offer || record.answer === "started") && record.answer !== "finished") {
    yield* read;
  }

  return {
    allowSwitch: Effect.gen(function* () {
      if (!mac) return true;
      yield* read;
      if (!missing()) return true;
      if (!asked) {
        asked = true;
        changed();
      }
      yield* Effect.logWarning("Agent Desktop's switch stays off: macOS permissions are missing", {
        accessibility: allowed.accessibility,
        screen: allowed.screen,
      });
      return false;
    }),
    current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh: Effect.suspend(() => (shown() ? read : Effect.void)),
    opensAtStart: shown(),
    answer: Effect.fn("MacPermissions.answer")(function* (answer: PermissionGuideAnswer) {
      if (!mac) return yield* notMac;
      yield* Effect.logInfo("the person answered the permission guide", { answer });
      yield* keep((saved) => ({
        ...saved,
        answer: answer === "start" ? "started" : answer === "later" ? "later" : "finished",
      }));
    }),
    openSettings: Effect.fn("MacPermissions.openSettings")(function* (kind: DevicePermissionKind) {
      if (!mac) return yield* notMac;
      yield* system.enlist(kind);
      if (kind === "screen") yield* screenAsked;
      yield* system.openPane(SETTINGS_PANES[kind]);
    }),
    askScreen: Effect.gen(function* () {
      if (!mac) return yield* notMac;
      yield* system.enlist("screen");
      yield* screenAsked;
    }),
    checkCapture: Effect.gen(function* () {
      if (!mac) return yield* notMac;
      const now = current();
      if (
        now === undefined ||
        permissionStep(now).action !== "capture-check" ||
        capture === "checking"
      ) {
        return yield* new MacPermissionsError({ problem: "not-offered" });
      }
      capture = "checking";
      changed();
      const went = yield* system.captureOnce;
      yield* Effect.logInfo("the permission guide's screen capture", { wentThrough: went });
      if (went) {
        // Still "checking" while the result is written; then the record says it is allowed.
        yield* keep((saved) => ({ ...saved, captureChecked: true }));
        capture = "idle";
      } else {
        capture = "failed";
        changed();
      }
    }),
    restartApp: Effect.gen(function* () {
      if (!mac) return yield* notMac;
      const now = current();
      if (now === undefined || permissionStep(now).action !== "screen-asked") {
        return yield* new MacPermissionsError({ problem: "not-offered" });
      }
      yield* Effect.logInfo("the app restarts for Screen Recording");
      yield* system.restart;
    }),
  } satisfies MacPermissions;
});
