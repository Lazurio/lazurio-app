import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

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
// the guide, and whether macOS was asked for Screen Recording, which asks its question only once.
export const GuideRecord = Schema.Struct({
  answer: Schema.optional(Schema.Literals(["later", "started", "finished"])),
  screenAsked: Schema.optional(Schema.Boolean),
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
  const keep = (next: GuideRecord) =>
    Effect.suspend(() => {
      record = next;
      changed();
      return store.write(next);
    });
  const current = (): DevicePermissions | undefined =>
    shown()
      ? {
          ...allowed,
          screenAsked: screenAskedNow ? "now" : record.screenAsked === true ? "before" : "never",
          guide: offered() ? "offer" : doneShown() ? "done" : "steps",
        }
      : undefined;
  const screenAsked = Effect.suspend(() => {
    if (screenAskedNow) return Effect.void;
    screenAskedNow = true;
    return keep({ ...record, screenAsked: true });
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
      yield* keep({
        ...record,
        answer: answer === "start" ? "started" : answer === "later" ? "later" : "finished",
      });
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
