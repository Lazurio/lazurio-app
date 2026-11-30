import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { UpdateState, UpdatesOffReason, UpdatesStatus } from "../shared/bridge.ts";
import { DeviceActivity, type DeviceActivityShape } from "./DeviceActivity.ts";
import { ElectronUpdater } from "./ElectronUpdater.ts";
import { encodeSettings, isOffered, settingsFrom, type UpdateChannel } from "./UpdateChannel.ts";

// The app's updater (docs/adr/0005, points 4 and 5), after the fork's DesktopUpdates
// (Lazurio/t3code, apps/desktop/src/updates). It runs only in a packaged app, checks 15 seconds
// after start and then every hour, downloads an update of the selected channel in the background,
// and installs it only once no agent works on the computer and the helpers have stopped.

const FIRST_CHECK = "15 seconds";
const CHECK_EVERY = "1 hour";
// A fallback for an idle change that came before the updater listened for it.
const IDLE_RECHECK = "30 seconds";

export type { UpdateState, UpdatesStatus } from "../shared/bridge.ts";

// The channel does not change while an install runs: it would end the install's state, and a quit
// would no longer wait for the attempt (quitDecision).
class UpdateChannelBusy extends Schema.TaggedError<UpdateChannelBusy>()("UpdateChannelBusy", {
  phase: Schema.String,
}) {
  override get message(): string {
    return `the update channel does not change while the app is ${this.phase}`;
  }
}

// The Device helper did not confirm, after the helpers stopped, that no tool can still run
// (docs/adr/0006, point 7): nothing installs and the helpers start again.
class DeviceNotStopped extends Schema.TaggedError<DeviceNotStopped>()("DeviceNotStopped", {}) {
  override get message(): string {
    return "the Device helper did not confirm that every agent's work ended";
  }
}

class UpdateSettingsError extends Schema.TaggedError<UpdateSettingsError>()("UpdateSettingsError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `the update settings could not be saved to ${this.path}`;
  }
}

export interface UpdatesOptions {
  readonly appVersion: string;
  readonly packaged: boolean;
  // Why this system cannot update the app by itself, if it cannot (docs/adr/0005, point 7).
  readonly unsupported: Option.Option<UpdatesOffReason>;
  // `<userData>/updates.json`.
  readonly settingsPath: string;
  // Stops every helper and waits for it to exit. On Windows a running helper keeps its .exe locked,
  // and the installer would fail.
  readonly stopHelpers: Effect.Effect<void>;
  // After a failed install, brings the stopped helpers back.
  readonly restartHelpers: Effect.Effect<void>;
  // Whether a channel has a release, asked after a failed check: Some(false) only when its feed
  // confirms none (ReleaseFeed.channelHasRelease), none when that is not known.
  readonly channelHasRelease?: (channel: UpdateChannel) => Effect.Effect<Option.Option<boolean>>;
}

export interface Updates {
  readonly current: () => UpdatesStatus;
  readonly changes: Stream.Stream<UpdatesStatus>;
  readonly check: Effect.Effect<void>;
  readonly setChannel: (
    channel: UpdateChannel,
  ) => Effect.Effect<void, UpdateSettingsError | UpdateChannelBusy>;
  // The window's Restart: installs a downloaded update and starts the new version, `true` when the
  // app quits to install it, `false` when there is none or the install failed.
  readonly install: Effect.Effect<boolean>;
  // The install of a quit: as `install`, but the app stays closed after it, and `false` at once
  // while the Device helper cannot be reached, so the update stays downloaded for a later quit. A
  // quit during an install joins that install.
  readonly installOnQuit: Effect.Effect<boolean>;
}

// What quitting the app does to an update (main.ts, before-quit): a ready update installs first,
// a quit while an install waits joins that install, and anything else quits. While the Device
// helper cannot be reached nothing could install, so the quit goes through.
export const quitDecision = (
  phase: UpdateState["phase"],
  deviceReachable = true,
): "install" | "wait" | "quit" =>
  !deviceReachable
    ? "quit"
    : phase === "ready"
      ? "install"
      : phase === "installing"
        ? "wait"
        : "quit";

// electron-updater's UpdateInfo, of which the updater reads only the version.
const decodeVersion = Schema.decodeUnknownOption(Schema.Struct({ version: Schema.String }));

const describe = (value: unknown): string =>
  value instanceof Error ? value.message : "electron-updater reported an error";

// The state a failed check or an updater error leaves: no release when the channel's feed
// confirms it has none (ReleaseFeed), a failure otherwise, network and feed failures among them.
export const failureState = (hasRelease: Option.Option<boolean>, problem: string): UpdateState =>
  Option.isSome(hasRelease) && !hasRelease.value
    ? { phase: "no-release" }
    : { phase: "failed", problem };

// Holds the computer for the install: asks the Device's activity until it answers `true`, waiting
// for it to become idle in between.
const holdComputer = (activity: DeviceActivityShape): Effect.Effect<void, never, Scope.Scope> =>
  activity.holdForUpdate.pipe(
    Effect.flatMap((held) =>
      held
        ? Effect.void
        : activity.idleChanges.pipe(
            Stream.filter((idle) => idle),
            Stream.runHead,
            Effect.flatMap((idle) => (Option.isSome(idle) ? Effect.void : Effect.never)),
            Effect.timeoutOrElse({ duration: IDLE_RECHECK, orElse: () => Effect.void }),
            Effect.andThen(Effect.suspend(() => holdComputer(activity))),
          ),
    ),
  );

export const make = Effect.fn("Updates.make")(function* (options: UpdatesOptions) {
  const updater = yield* ElectronUpdater;
  const fileSystem = yield* FileSystem.FileSystem;
  const activity = yield* DeviceActivity;
  const settings = settingsFrom(
    yield* fileSystem.readFileString(options.settingsPath).pipe(Effect.option),
    options.appVersion,
  );
  const off: Option.Option<UpdatesOffReason> = options.packaged
    ? options.unsupported
    : Option.some("unpackaged");
  let latest: UpdatesStatus = {
    channel: settings.channel,
    state: Option.match(off, {
      onNone: (): UpdateState => ({ phase: "idle" }),
      onSome: (reason): UpdateState => ({ phase: "off", reason }),
    }),
  };
  const status = yield* SubscriptionRef.make(latest);
  const setStatus = (next: UpdatesStatus) =>
    Effect.suspend(() => {
      latest = next;
      return SubscriptionRef.set(status, next);
    });
  const setState = (state: UpdateState) => setStatus({ ...latest, state });

  const offered = (version: string) =>
    isOffered({ running: options.appVersion, offered: version, channel: latest.channel });

  // electron-updater's channel setter turns allowDowngrade on, so it goes off after it.
  const applyChannel = Effect.fn("Updates.applyChannel")(function* (channel: UpdateChannel) {
    yield* updater.setChannel(channel);
    yield* updater.setAllowPrerelease(channel === "nightly");
    yield* updater.setAllowDowngrade(false);
    yield* updater.setFullChangelog(channel === "nightly");
  });

  // A failed check: no release when the channel's feed confirms it has none, a failure otherwise.
  // The failure shows at once; the feed's answer turns it into no release only while that same
  // failure is still the status: a newer state or another channel since then discards the answer.
  const failed = (problem: string) =>
    Effect.suspend(() => {
      const failure: UpdatesStatus = { ...latest, state: { phase: "failed", problem } };
      return setStatus(failure).pipe(
        Effect.andThen(options.channelHasRelease?.(failure.channel) ?? Effect.succeedNone),
        Effect.flatMap((hasRelease) =>
          latest === failure ? setState(failureState(hasRelease, problem)) : Effect.void,
        ),
      );
    });

  const check = Effect.suspend(() => {
    const phase = latest.state.phase;
    if (phase !== "idle" && phase !== "failed" && phase !== "no-release") return Effect.void;
    return setState({ phase: "checking" }).pipe(
      Effect.andThen(updater.checkForUpdates),
      Effect.catch((error) => failed(error.message)),
    );
  }).pipe(Effect.withSpan("Updates.check"));

  const onAvailable = (info: unknown) =>
    Effect.suspend(() => {
      const version = decodeVersion(info);
      if (Option.isNone(version) || !offered(version.value.version)) {
        return Effect.logInfo(
          "ignoring an update outside the channel or below the running build",
        ).pipe(Effect.andThen(setState({ phase: "idle" })));
      }
      return setState({ phase: "downloading", version: version.value.version }).pipe(
        Effect.andThen(updater.downloadUpdate),
        Effect.catch((error) => setState({ phase: "failed", problem: error.message })),
      );
    });

  const onDownloaded = (info: unknown) =>
    Effect.suspend(() => {
      const version = decodeVersion(info);
      if (Option.isNone(version) || !offered(version.value.version))
        return setState({ phase: "idle" });
      return setState({ phase: "ready", version: version.value.version }).pipe(
        Effect.andThen(
          Effect.logInfo("update ready").pipe(
            Effect.annotateLogs({ version: version.value.version }),
          ),
        ),
      );
    });

  // One install at a time: every call while it runs waits for the same attempt, so a second quit or
  // a closed window never ends the app before the install is safe or has failed. Starting an
  // install and changing the channel take turns (transitions), so neither overwrites the other.
  const transitions = Semaphore.makeUnsafe(1);
  let attempt: Option.Option<Deferred.Deferred<boolean>> = Option.none();
  // A quit installs and the app stays closed; only the window's Restart starts the new version.
  const runInstall = (version: string, relaunch: boolean) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* holdComputer(activity);
        yield* options.stopHelpers;
        if (!(yield* activity.confirmStopped)) return yield* new DeviceNotStopped();
        yield* updater.install({ isSilent: true, isForceRunAfter: relaunch });
        yield* setState({ phase: "restarting", version });
        yield* updater.quitForUpdate({ relaunch });
      }),
    ).pipe(
      Effect.as(true),
      // After a failed install, the helpers come back.
      Effect.catch((error) =>
        setState({ phase: "failed", problem: error.message }).pipe(
          Effect.andThen(options.restartHelpers),
          Effect.as(false),
        ),
      ),
    );
  type InstallStep =
    | { readonly kind: "join"; readonly done: Deferred.Deferred<boolean> }
    | { readonly kind: "none" }
    | {
        readonly kind: "start";
        readonly done: Deferred.Deferred<boolean>;
        readonly version: string;
      };
  const beginInstall = Semaphore.withPermit(
    transitions,
    Effect.suspend((): Effect.Effect<InstallStep> => {
      if (Option.isSome(attempt)) return Effect.succeed({ kind: "join", done: attempt.value });
      const state = latest.state;
      if (state.phase !== "ready") return Effect.succeed({ kind: "none" });
      const done = Deferred.makeUnsafe<boolean>();
      attempt = Option.some(done);
      return setState({ phase: "installing", version: state.version }).pipe(
        Effect.as<InstallStep>({ kind: "start", done, version: state.version }),
      );
    }),
  );
  // A call that joins an install already under way keeps that install's relaunch.
  const installWith = (relaunch: boolean) =>
    beginInstall.pipe(
      Effect.flatMap((step) => {
        if (step.kind === "join") return Deferred.await(step.done);
        if (step.kind === "none") return Effect.succeed(false);
        return runInstall(step.version, relaunch).pipe(
          Effect.tap((installed) =>
            Effect.suspend(() => {
              if (!installed) attempt = Option.none();
              return Deferred.succeed(step.done, installed);
            }),
          ),
        );
      }),
      Effect.withSpan("Updates.install"),
    );
  const install = installWith(true);

  const setChannel = Effect.fn("Updates.setChannel")(function* (channel: UpdateChannel) {
    // The whole change takes its turn with starting an install (transitions).
    const changed = yield* Semaphore.withPermit(
      transitions,
      Effect.gen(function* () {
        if (channel === latest.channel) return false;
        const phase = latest.state.phase;
        if (phase === "installing" || phase === "restarting") {
          return yield* new UpdateChannelBusy({ phase });
        }
        yield* fileSystem
          .writeFileString(options.settingsPath, encodeSettings({ channel }))
          .pipe(
            Effect.mapError(
              (cause) => new UpdateSettingsError({ path: options.settingsPath, cause }),
            ),
          );
        const state: UpdateState = latest.state.phase === "off" ? latest.state : { phase: "idle" };
        yield* setStatus({ channel, state });
        if (state.phase === "off") return false;
        yield* applyChannel(channel);
        return true;
      }),
    );
    if (changed) yield* check;
  });

  if (Option.isNone(off)) {
    const services = yield* Effect.context<never>();
    const run = (effect: Effect.Effect<void>) => {
      Effect.runForkWith(services)(effect);
    };
    // The updater downloads and installs only on its own steps below.
    yield* updater.setAutoDownload(false);
    yield* updater.setAutoInstallOnAppQuit(false);
    yield* applyChannel(latest.channel);
    yield* updater.on("update-available", (info) => run(onAvailable(info)));
    yield* updater.on("update-not-available", () => run(setState({ phase: "idle" })));
    yield* updater.on("update-downloaded", (info) => run(onDownloaded(info)));
    yield* updater.on("error", (error) => run(failed(describe(error))));
    yield* Effect.sleep(FIRST_CHECK).pipe(
      Effect.andThen(check.pipe(Effect.repeat(Schedule.spaced(CHECK_EVERY)))),
      Effect.forkScoped,
    );
  }

  const updates: Updates = {
    current: () => latest,
    changes: SubscriptionRef.changes(status),
    check,
    setChannel,
    install,
    // An install already under way stopped the helpers itself, so the quit joins it.
    installOnQuit: Effect.suspend(() =>
      Option.isSome(attempt)
        ? installWith(false)
        : activity.reachable.pipe(
            Effect.flatMap((reachable) =>
              reachable
                ? installWith(false)
                : Effect.logWarning(
                    "the app quits without installing the update: the Device helper cannot be reached",
                  ).pipe(Effect.as(false)),
            ),
          ),
    ),
  };
  return updates;
});
