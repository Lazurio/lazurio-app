import type { ChannelState } from "@lazurio/app-contracts/device/v1";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type {
  DeviceChannelState,
  DeviceStatus,
  DeviceSwitchPhase,
  DeviceSwitchProblem,
  DeviceSwitchStatus,
} from "../shared/bridge.ts";
import type { AuthClientShape, AuthState, HandOver, HandOverError } from "./AuthClient.ts";
import type { DeviceEnvironments } from "./DeviceEnvironments.ts";
import { withoutHelper, type DeviceRequestError, type DeviceService } from "./DeviceService.ts";
import type { MacPermissions } from "./MacPermissions.ts";
import {
  environmentName,
  keptNames,
  namedEnvironment,
  type EnvironmentNames,
} from "../shared/environmentName.ts";
import { shownEnvironmentOriginOf } from "./Navigation.ts";

// Agent Desktop's switches (docs/adr/0006, contract v3): on by a click in a native window, then on
// until the person turns it off, across restarts too (no browser sign-in when it goes on again).
// Refused or a final answer of Auth turns it off with its reason and tells the person. The
// hand-over stays Redacted in memory, goes to the helper once and is wiped; nothing logs it.

// Lazurio Auth that does not answer, or answers 503, is asked again after this long, doubling up to
// the limit; a hand-over resets it.
const AUTH_RETRY_FIRST = Duration.seconds(1);
const AUTH_RETRY_MAX = Duration.seconds(60);
// How often an outage of Lazurio Auth that goes on is noted in the log, at its next attempt.
const OUTAGE_NOTED_EVERY = Duration.hours(1);
// A channel the helper could not start (it reports Off on its own) is started again after this.
const CHANNEL_RETRY = Duration.seconds(5);
// The helper confirms a channel's stop within this, or the app ends the helper (fail-safe).
const STOP_WITHIN = Duration.seconds(5);

export class DeviceSwitchError extends Schema.TaggedError<DeviceSwitchError>()(
  "DeviceSwitchError",
  {
    // not-listed: no Environment of that origin in the list; not-addable: the main window does not
    // show that Environment; not-saved: the list could not be written; stop-not-confirmed: the
    // helper did not confirm a channel's stop; unavailable: the helper cannot be reached.
    problem: Schema.Literals([
      "not-listed",
      "not-addable",
      "not-saved",
      "stop-not-confirmed",
      "unavailable",
    ]),
  },
) {
  override get message(): string {
    return `Agent Desktop's switch: ${this.problem}`;
  }
}

// How the channel the last StartChannel opened ended, as the helper reports it.
type Outcome =
  | { readonly _tag: "NeedsHandOver"; readonly retryAfter: Duration.Duration }
  | { readonly _tag: "Refused"; readonly reason: string; readonly httpStatus: number }
  // No channel: the helper could not start one.
  | { readonly _tag: "Off" };

const outcomeOf = (state: ChannelState): Outcome | undefined => {
  switch (state.state.case) {
    case "needsHandOver":
      return {
        _tag: "NeedsHandOver",
        retryAfter: Duration.millis(Number(state.state.value.retryAfterMs)),
      };
    case "refused":
      return {
        _tag: "Refused",
        reason: state.state.value.reason,
        httpStatus: state.state.value.httpStatus,
      };
    case "off":
      return { _tag: "Off" };
    default:
      return undefined;
  }
};

// A final answer of Lazurio Auth to a hand-over turns the switch off; 503 is asked again.
const handOverProblem = (error: HandOverError): Option.Option<DeviceSwitchProblem> => {
  switch (error.reason) {
    case "unavailable":
      return Option.none();
    case "unknown-environment":
    case "not-permitted":
    case "not-member":
    case "environment-state-conflict":
      return Option.some({ from: "auth", reason: error.reason });
    default:
      return Option.some({ from: "auth", reason: "rejected" });
  }
};

interface Entry {
  phase: DeviceSwitchPhase;
  // The switch's work while it is on.
  fiber: Option.Option<Fiber.Fiber<void>>;
  // Whether the switch waits for how its channel ends; only then do outcomes count.
  accepting: boolean;
  readonly outcomes: Queue.Queue<Outcome>;
}

const OFF: DeviceSwitchPhase = { phase: "off", problem: null };
const stoppedByEndingHelper = (at: number): DeviceSwitchPhase => ({
  phase: "off",
  problem: { from: "app", reason: "stop-not-confirmed" },
  at,
});

// How a channel's stop ended: the helper confirmed it; it did not, and the app ended the helper and
// confirmed that every engine ended; or not even that is confirmed.
type StopOutcome = "stopped" | "helper-ended" | "unknown";
const NO_CHANNEL: DeviceChannelState = { state: "off" };

export interface DeviceSwitchesOptions {
  readonly device: Pick<
    DeviceService,
    "current" | "subscribe" | "onChannel" | "startChannel" | "stopChannel" | "stop" | "endHelper"
  >;
  readonly auth: AuthClientShape;
  readonly environments: DeviceEnvironments;
  // Reads the names an Environment's Lazurio gives (ShellNames.read, with the main window's
  // session); none when it could not. It never fails.
  readonly readNames: (origin: string) => Effect.Effect<Option.Option<EnvironmentNames>>;
  // macOS's permissions: on a Mac a switch goes on only with both allowed (MacPermissions.ts).
  readonly permissions: Pick<MacPermissions, "allowSwitch" | "current" | "subscribe">;
  // A switch went off by itself, or one the person left on could not go on again at the start
  // because macOS's permissions are missing: the app tells the person, whose window may be hidden.
  readonly offByItself: (
    origin: string,
    problem: DeviceSwitchProblem | "permissions",
  ) => Effect.Effect<void>;
}

export interface DeviceSwitches {
  readonly current: () => DeviceStatus;
  readonly subscribe: (listener: () => void) => () => void;
  readonly stop: Effect.Effect<void, DeviceRequestError>;
  readonly setSwitch: (origin: string, on: boolean) => Effect.Effect<void, DeviceSwitchError>;
  readonly addEnvironment: (origin: string) => Effect.Effect<void, DeviceSwitchError>;
  readonly removeEnvironment: (origin: string) => Effect.Effect<void, DeviceSwitchError>;
  // Fails with not-saved when the sealed session could not be removed: the next start opens it.
  readonly signOut: Effect.Effect<void, DeviceSwitchError>;
  // The address the main window's page shows now.
  readonly pageShown: (address: string) => void;
  // The app ends, for a quit or to install an update: every switch's work stops before the helpers
  // do, with no notice and its consent kept, so the switches the person left on go on again at the
  // next start. Stopping the helpers then ends the channels.
  readonly appEnds: Effect.Effect<void>;
}

const hostOf = (origin: string): string => URL.parse(origin)?.hostname ?? origin;

// Runs the switches for as long as the scope lives; closing it ends every switch's work.
export const run = Effect.fn("DeviceSwitches.run")(function* (options: DeviceSwitchesOptions) {
  const { device, auth, environments, readNames, permissions, offByItself } = options;
  const scope = yield* Effect.scope;

  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  // Set once the app ends: from then on no switch goes off "by itself".
  let appEnding = false;

  const entries = new Map<string, Entry>();
  const entryOf = Effect.fn("DeviceSwitches.entryOf")(function* (origin: string) {
    const known = entries.get(origin);
    if (known !== undefined) return known;
    const entry: Entry = {
      phase: OFF,
      fiber: Option.none(),
      accepting: false,
      outcomes: yield* Queue.unbounded<Outcome>(),
    };
    entries.set(origin, entry);
    return entry;
  });
  for (const origin of environments.origins()) yield* entryOf(origin);

  let account: AuthState = yield* auth.state;
  // The account's name from the sign-in's ID token, read again at every change of the state.
  let accountName = Option.getOrUndefined(yield* auth.accountName);
  yield* auth.changes.pipe(
    Stream.runForEach((next) =>
      Effect.gen(function* () {
        account = next;
        accountName = Option.getOrUndefined(yield* auth.accountName);
        changed();
      }),
    ),
    Effect.forkIn(scope),
  );

  let shownOrigin: string | undefined;

  // The Environments whose names to read, one read at a time, apart from every switch: a read that
  // fails or takes long holds up neither adding an Environment nor a switch. Names read for an
  // Environment the person removed meanwhile are not kept.
  const toName = yield* Queue.unbounded<string>();
  yield* Effect.gen(function* () {
    const origin = yield* Queue.take(toName);
    if (!environments.origins().includes(origin)) return;
    const names = yield* readNames(origin);
    if (Option.isNone(names)) return;
    // A stand-in that only repeats the address never replaces a name kept before.
    const kept = yield* Effect.exit(
      environments.setNames(origin, keptNames(origin, names.value, environments.names(origin))),
    );
    if (Exit.isFailure(kept)) {
      yield* Effect.logWarning("the Environment's names could not be saved", { origin });
    }
    changed();
  }).pipe(Effect.forever, Effect.forkIn(scope));

  const stopListening = device.onChannel((state) => {
    const entry = entries.get(state.environmentId);
    const outcome = outcomeOf(state);
    if (entry?.accepting === true && outcome !== undefined) {
      entry.accepting = false;
      Queue.offerUnsafe(entry.outcomes, outcome);
    }
  });
  yield* Effect.addFinalizer(() => Effect.sync(stopListening));

  const setPhase = (entry: Entry, phase: DeviceSwitchPhase) =>
    Effect.sync(() => {
      entry.phase = phase;
      changed();
    });

  // One sign-in for every switch that waits for it. It runs apart from the switches, so turning one
  // off does not end the sign-in another waits for; it ends when no switch waits any more.
  const signInLock = yield* Semaphore.make(1);
  let signInFiber: Option.Option<Fiber.Fiber<void, Effect.Error<AuthClientShape["signIn"]>>> =
    Option.none();
  const signIn = signInLock
    .withPermits(1)(
      Effect.gen(function* () {
        if (Option.isSome(signInFiber)) return signInFiber.value;
        const fiber = yield* auth.signIn.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              signInFiber = Option.none();
            }),
          ),
          Effect.forkIn(scope),
        );
        signInFiber = Option.some(fiber);
        return fiber;
      }),
    )
    .pipe(Effect.flatMap(Fiber.join));
  const endUnwantedSignIn = Effect.suspend(() => {
    const waiting = [...entries.values()].some((entry) => entry.phase.phase === "signing-in");
    return waiting || Option.isNone(signInFiber) ? Effect.void : Fiber.interrupt(signInFiber.value);
  });

  // Gives the helper the hand-over once, then wipes the app's copy of its bytes.
  const startChannel = (origin: string, handOver: HandOver) =>
    Effect.suspend(() => {
      const bytes = new TextEncoder().encode(Redacted.value(handOver.handOver));
      Redacted.wipeUnsafe(handOver.handOver);
      const host = hostOf(origin);
      return device
        .startChannel({
          environmentId: origin,
          // The helper's label never carries the Environment's own name (DeviceService.ChannelStart).
          environmentLabel: environmentName(origin).name,
          displayLabel: namedEnvironment(origin, environments.names(origin)).name,
          attachUrl: `wss://${host}/.lazurio/computers/attach`,
          handOver: bytes,
        })
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              bytes.fill(0);
            }),
          ),
        );
    });

  // The fail-safe after a stop the helper did not confirm: the helper ends whole, which closes every
  // channel. Every switch then says Off only when that end is confirmed, and unknown otherwise. The
  // other switches' work ends without waiting for it, since one of them may be ending too.
  const failSafe = Effect.fn("DeviceSwitches.failSafe")(function* (caller: Entry) {
    const confirmed = yield* device.endHelper;
    const at = yield* Clock.currentTimeMillis;
    for (const entry of entries.values()) {
      const fiber = entry.fiber;
      entry.fiber = Option.none();
      entry.accepting = false;
      if (entry !== caller && Option.isSome(fiber)) {
        yield* Fiber.interrupt(fiber.value).pipe(Effect.forkIn(scope));
      }
      entry.phase = confirmed ? stoppedByEndingHelper(at) : { phase: "unknown" };
    }
    changed();
    return confirmed ? "helper-ended" : "unknown";
  });

  // Closes the Environment's channel and waits for the helper's confirmation; without it, within
  // STOP_WITHIN or at all, the fail-safe runs. It cannot be cut short half-way.
  const stopConfirmed = Effect.fn("DeviceSwitches.stopConfirmed")(function* (
    origin: string,
    entry: Entry,
  ) {
    yield* setPhase(entry, { phase: "stopping" });
    const stopped = yield* Effect.exit(
      device.stopChannel(origin).pipe(Effect.timeout(STOP_WITHIN)),
    );
    if (Exit.isSuccess(stopped)) return "stopped" satisfies StopOutcome;
    yield* Effect.logWarning("the Device helper did not confirm a channel's stop", { origin });
    return yield* failSafe(entry);
  }, Effect.uninterruptible);

  // The switch went off by itself: the helper's channel is stopped as when the person turns it off,
  // and the reason stays with the switch until it is turned on again.
  const turnedOff = Effect.fn("DeviceSwitches.turnedOff")(function* (
    origin: string,
    entry: Entry,
    problem: DeviceSwitchProblem,
  ) {
    entry.accepting = false;
    if (appEnding) {
      entry.fiber = Option.none();
      return yield* Effect.logInfo("Agent Desktop's switch stops as the app ends", { origin });
    }
    yield* Effect.logWarning("Agent Desktop's switch went off", { origin, problem });
    const outcome = yield* stopConfirmed(origin, entry);
    entry.fiber = Option.none();
    // Never silently: the person's consent stays, and the app says why the switch is off, before
    // the window shows it.
    yield* offByItself(origin, problem);
    if (outcome === "stopped") {
      yield* setPhase(entry, { phase: "off", problem, at: yield* Clock.currentTimeMillis });
    }
  });

  // The work of a switch that is on, until it goes off by itself or the person turns it off.
  // `resumed`: the app turned on a switch the person left on, at its start; it opens no sign-in in
  // the browser then, and a missing session turns the switch off with its reason instead.
  const work = Effect.fn("DeviceSwitches.work")(function* (
    origin: string,
    entry: Entry,
    resumed: boolean,
  ) {
    // A sign-in may still happen in the first round after the person's click: the app may not be
    // signed in yet, or the session it kept may no longer be valid. Later a lost session turns
    // the switch off.
    let maySignIn = !resumed;
    let authRetry = AUTH_RETRY_FIRST;
    // Lazurio Auth out of reach, as in each dark wake of a sleeping Mac: the outage's first failure
    // is logged, the others only counted, an outage that goes on is noted once an hour, and the
    // hand-over that ends it says how many attempts failed since when.
    let outage: { readonly since: number; failed: number; noted: number } | undefined;
    const unreachable = Effect.fn("DeviceSwitches.unreachable")(function* (
      message: string,
      problem: string,
    ) {
      const now = yield* Clock.currentTimeMillis;
      if (outage === undefined) {
        outage = { since: now, failed: 1, noted: now };
        return yield* Effect.logWarning(message, { origin, problem });
      }
      outage.failed += 1;
      if (now - outage.noted < Duration.toMillis(OUTAGE_NOTED_EVERY)) return;
      outage.noted = now;
      yield* Effect.logWarning("Lazurio Auth still out of Agent Desktop's reach", {
        origin,
        attempts: outage.failed,
        since: DateTime.formatIso(DateTime.makeUnsafe(outage.since)),
      });
    });
    const waitForAuth = Effect.gen(function* () {
      yield* setPhase(entry, { phase: "retrying", cause: "auth-unavailable" });
      yield* Effect.sleep(authRetry);
      authRetry = Duration.min(Duration.times(authRetry, 2), AUTH_RETRY_MAX);
    });
    while (true) {
      if ((yield* auth.state) === "signedOut") {
        if (!maySignIn) {
          return yield* turnedOff(origin, entry, { from: "auth", reason: "signed-out" });
        }
        yield* setPhase(entry, { phase: "signing-in" });
        const signedIn = yield* Effect.result(signIn);
        if (Result.isFailure(signedIn)) {
          const error = signedIn.failure;
          // The browser has not opened when the issuer's discovery fails, so it may be asked again.
          if (error._tag === "AuthUnreachableError" && error.operation === "discovery") {
            yield* unreachable("Agent Desktop's sign-in did not finish", error.message);
            yield* waitForAuth;
            continue;
          }
          yield* Effect.logWarning("Agent Desktop's sign-in did not finish", {
            origin,
            problem: error.message,
          });
          return yield* turnedOff(origin, entry, { from: "auth", reason: "sign-in-failed" });
        }
        maySignIn = false;
      }
      yield* setPhase(entry, { phase: "connecting" });
      const handOver = yield* Effect.result(auth.handOver(origin));
      if (Result.isFailure(handOver)) {
        const error = handOver.failure;
        if (error._tag === "AuthUnreachableError") {
          yield* unreachable("Agent Desktop got no hand-over", error.message);
          yield* waitForAuth;
          continue;
        }
        yield* Effect.logWarning("Agent Desktop got no hand-over", {
          origin,
          problem: error.message,
        });
        if (error._tag === "SignedOutError") {
          if (maySignIn && (yield* auth.state) === "signedOut") {
            maySignIn = false;
            // The session the app kept was no longer valid: sign in once, then ask again.
            yield* setPhase(entry, { phase: "signing-in" });
            const signedIn = yield* Effect.result(signIn);
            if (Result.isSuccess(signedIn)) continue;
            return yield* turnedOff(origin, entry, { from: "auth", reason: "sign-in-failed" });
          }
          return yield* turnedOff(origin, entry, { from: "auth", reason: "signed-out" });
        }
        const problem = handOverProblem(error);
        if (Option.isNone(problem)) {
          yield* waitForAuth;
          continue;
        }
        return yield* turnedOff(origin, entry, problem.value);
      }
      maySignIn = false;
      authRetry = AUTH_RETRY_FIRST;
      if (outage !== undefined) {
        yield* Effect.logInfo("Agent Desktop got its hand-over again", {
          origin,
          failedAttempts: outage.failed,
          since: DateTime.formatIso(DateTime.makeUnsafe(outage.since)),
        });
        outage = undefined;
      }

      // Outcomes count from before the start, so none that comes quickly is missed.
      yield* Queue.clear(entry.outcomes);
      entry.accepting = true;
      const started = yield* Effect.result(startChannel(origin, handOver.success));
      if (Result.isFailure(started)) {
        yield* Effect.logWarning("the Device helper did not take the channel", {
          origin,
          problem: started.failure.message,
        });
        return yield* turnedOff(origin, entry, { from: "app", reason: "helper-unavailable" });
      }
      yield* setPhase(entry, { phase: "channel" });
      const outcome = yield* Queue.take(entry.outcomes);
      switch (outcome._tag) {
        case "Refused":
          return yield* turnedOff(origin, entry, {
            from: "helper",
            reason: outcome.reason,
            httpStatus: outcome.httpStatus,
          });
        case "NeedsHandOver":
          yield* setPhase(entry, { phase: "retrying", cause: "needs-hand-over" });
          yield* Effect.sleep(outcome.retryAfter);
          break;
        case "Off":
          yield* setPhase(entry, { phase: "retrying", cause: "needs-hand-over" });
          yield* Effect.sleep(CHANNEL_RETRY);
          break;
      }
    }
  });

  // What the person does, one at a time.
  const personLock = yield* Semaphore.make(1);
  const byPerson = <A, E>(effect: Effect.Effect<A, E>) => personLock.withPermits(1)(effect);

  const turnOn = Effect.fn("DeviceSwitches.turnOn")(function* (origin: string) {
    const entry = entries.get(origin);
    if (entry === undefined || !environments.origins().includes(origin)) {
      return yield* new DeviceSwitchError({ problem: "not-listed" });
    }
    if (Option.isSome(entry.fiber)) return;
    if (device.current().state !== "ready") {
      return yield* new DeviceSwitchError({ problem: "unavailable" });
    }
    // On a Mac without both permissions the switch stays off: no sign-in, no hand-over, no channel.
    // The window shows the permissions instead.
    if (!(yield* permissions.allowSwitch)) return;
    yield* environments
      .setLeftOn(origin, true)
      .pipe(Effect.mapError(() => new DeviceSwitchError({ problem: "not-saved" })));
    yield* Effect.logInfo("Agent Desktop's switch on", { origin });
    yield* setPhase(entry, { phase: "connecting" });
    entry.fiber = Option.some(yield* work(origin, entry, false).pipe(Effect.forkIn(scope)));
  });

  // At the app's start, once the Device helper is ready: every switch the person left on goes on
  // again, without a click. On a Mac without both permissions it stays off, and the window and a
  // notice say why.
  const resume = Effect.fn("DeviceSwitches.resume")(function* () {
    for (const origin of environments.origins()) {
      if (!environments.leftOn(origin)) continue;
      const entry = yield* entryOf(origin);
      if (Option.isSome(entry.fiber)) continue;
      if (!(yield* permissions.allowSwitch)) {
        yield* offByItself(origin, "permissions");
        continue;
      }
      yield* Effect.logInfo("Agent Desktop's switch on again, as the person left it", { origin });
      yield* setPhase(entry, { phase: "connecting" });
      entry.fiber = Option.some(yield* work(origin, entry, true).pipe(Effect.forkIn(scope)));
    }
  });

  // Turns the switch off and says how: it was off, its stop was confirmed, or the fail-safe ran.
  const turnOff = Effect.fn("DeviceSwitches.turnOff")(function* (origin: string) {
    const entry = entries.get(origin);
    if (entry === undefined) return "was-off" as const;
    const fiber = entry.fiber;
    entry.fiber = Option.none();
    entry.accepting = false;
    if (Option.isSome(fiber)) yield* Fiber.interrupt(fiber.value);
    // An Off switch keeps the reason it went off with.
    if (entry.phase.phase === "off") return "was-off" as const;
    yield* Effect.logInfo("Agent Desktop's switch off", { origin });
    const outcome = yield* stopConfirmed(origin, entry);
    if (outcome === "stopped") yield* setPhase(entry, OFF);
    yield* endUnwantedSignIn;
    return outcome;
  });
  const notConfirmed = new DeviceSwitchError({ problem: "stop-not-confirmed" });
  // The person turned the switch off: its consent ends, and it stays off at the next start.
  const revoke = (origin: string) =>
    environments
      .setLeftOn(origin, false)
      .pipe(Effect.mapError(() => new DeviceSwitchError({ problem: "not-saved" })));

  // The switches the person left on go on again once the helper is ready, once per run. A helper
  // that failed or was lost before that cannot turn them on: each says so, so none hides.
  const helperOutcome = yield* Queue.unbounded<"ready" | "unavailable">();
  const watchHelper = () => {
    const { state } = device.current();
    if (state === "ready") Queue.offerUnsafe(helperOutcome, "ready");
    else if (state === "failed" || state === "lost")
      Queue.offerUnsafe(helperOutcome, "unavailable");
  };
  const stopWatchingHelper = device.subscribe(watchHelper);
  yield* Effect.addFinalizer(() => Effect.sync(stopWatchingHelper));
  watchHelper();
  const helperUnavailable: DeviceSwitchProblem = { from: "app", reason: "helper-unavailable" };
  yield* Queue.take(helperOutcome).pipe(
    Effect.tap(() => Effect.sync(stopWatchingHelper)),
    Effect.flatMap((outcome) =>
      outcome === "ready"
        ? byPerson(resume())
        : Effect.forEach(
            environments.origins().filter((origin) => environments.leftOn(origin)),
            (origin) => offByItself(origin, helperUnavailable),
            { discard: true },
          ),
    ),
    Effect.forkIn(scope),
  );

  const addable = (): string | null =>
    shownOrigin === undefined || environments.origins().includes(shownOrigin) ? null : shownOrigin;

  // A listed Environment's switch for the window, with the names its Lazurio gave.
  const switchStatus = (origin: string, channel: DeviceChannelState): DeviceSwitchStatus => {
    const { name, organization } = environments.names(origin);
    return {
      origin,
      host: hostOf(origin),
      ...(name === undefined ? {} : { name }),
      ...(organization === undefined ? {} : { organization }),
      switch: entries.get(origin)?.phase ?? OFF,
      channel,
      ...(environments.leftOn(origin) ? { consent: true as const } : {}),
    };
  };

  const switches: DeviceSwitches = {
    current: () => {
      const helper = device.current();
      const channelOf = (origin: string) =>
        helper.environments.find((environment) => environment.environmentId === origin)?.channel ??
        NO_CHANNEL;
      const missing = permissions.current();
      return {
        ...helper,
        account: account === "signedIn" ? "signed-in" : "signed-out",
        ...(account === "signedIn" && accountName !== undefined ? { accountName } : {}),
        switches: environments.origins().map((origin) => switchStatus(origin, channelOf(origin))),
        addable: addable(),
        ...(missing === undefined ? {} : { permissions: missing }),
      };
    },
    subscribe: (listener) => {
      listeners.add(listener);
      const stopDevice = device.subscribe(listener);
      const stopPermissions = permissions.subscribe(listener);
      return () => {
        listeners.delete(listener);
        stopDevice();
        stopPermissions();
      };
    },
    stop: device.stop,
    // Off fails only when nothing confirmed the channel's end; after the helper's confirmed end the
    // switch is truly off and says why.
    // Off stops the channel first, also when the consent cannot be saved as revoked; then that
    // failure is reported. A stop nothing confirmed is reported before it.
    setSwitch: (origin, on) =>
      byPerson(
        on
          ? turnOn(origin)
          : Effect.gen(function* () {
              const outcome = yield* turnOff(origin);
              const revoked = yield* Effect.exit(revoke(origin));
              changed();
              if (outcome === "unknown") return yield* notConfirmed;
              if (Exit.isFailure(revoked)) {
                return yield* new DeviceSwitchError({ problem: "not-saved" });
              }
            }),
      ),
    addEnvironment: (origin) =>
      byPerson(
        Effect.gen(function* () {
          if (origin !== addable()) return yield* new DeviceSwitchError({ problem: "not-addable" });
          yield* environments
            .add(origin)
            .pipe(Effect.mapError(() => new DeviceSwitchError({ problem: "not-saved" })));
          yield* entryOf(origin);
          yield* Effect.logInfo("Agent Desktop's Environment added", { origin });
          changed();
          // The main window shows this Environment's Lazurio now: its names, once.
          Queue.offerUnsafe(toName, origin);
        }),
      ),
    removeEnvironment: (origin) =>
      byPerson(
        Effect.gen(function* () {
          if (!environments.origins().includes(origin)) {
            return yield* new DeviceSwitchError({ problem: "not-listed" });
          }
          // The Environment stays listed until its channel's stop is confirmed.
          const outcome = yield* turnOff(origin);
          if (outcome !== "stopped" && outcome !== "was-off") return yield* notConfirmed;
          yield* environments
            .remove(origin)
            .pipe(Effect.mapError(() => new DeviceSwitchError({ problem: "not-saved" })));
          entries.delete(origin);
          yield* Effect.logInfo("Agent Desktop's Environment removed", { origin });
          changed();
        }),
      ),
    signOut: byPerson(
      Effect.gen(function* () {
        let allStopped = true;
        let allRevoked = true;
        for (const origin of entries.keys()) {
          const outcome = yield* turnOff(origin);
          if (outcome !== "stopped" && outcome !== "was-off") allStopped = false;
          // Signing out ends the consent of every switch, as turning each off would; a consent
          // that cannot be saved as revoked makes the sign-out fail, after every channel stopped.
          if (Exit.isFailure(yield* Effect.exit(revoke(origin)))) allRevoked = false;
        }
        changed();
        if (Option.isSome(signInFiber)) yield* Fiber.interrupt(signInFiber.value);
        // Ending the session opens no channel, so it ends even when a stop was not confirmed.
        const signedOut = yield* Effect.result(auth.signOut);
        if (!allStopped) return yield* notConfirmed;
        if (!allRevoked || Result.isFailure(signedOut)) {
          return yield* new DeviceSwitchError({ problem: "not-saved" });
        }
      }),
    ).pipe(Effect.withSpan("DeviceSwitches.signOut")),
    pageShown: (address) => {
      const next = shownEnvironmentOriginOf(address);
      if (next === shownOrigin) return;
      shownOrigin = next;
      // An Environment already listed whose Lazurio the main window shows: its names, once more.
      if (next !== undefined && environments.origins().includes(next)) {
        Queue.offerUnsafe(toName, next);
      }
      changed();
    },
    appEnds: Effect.gen(function* () {
      appEnding = true;
      for (const [origin, entry] of entries) {
        const fiber = entry.fiber;
        if (Option.isNone(fiber)) continue;
        entry.fiber = Option.none();
        entry.accepting = false;
        yield* Fiber.interrupt(fiber.value);
        yield* Effect.logInfo("Agent Desktop's switch stops as the app ends", { origin });
      }
    }).pipe(Effect.withSpan("DeviceSwitches.appEnds")),
  };
  return switches;
});

// Without a Device helper, missing or failed before it connected: no switch can go on, but the
// person still sees the Environments they added with any consent they left, and the account, and
// can revoke a consent, remove an Environment or sign out, so nothing survives unseen until the
// helper works again (docs/adr/0006, consent until revoked).
export const withoutDevice = Effect.fn("DeviceSwitches.withoutDevice")(function* (options: {
  readonly state: "absent" | "failed";
  readonly auth: AuthClientShape;
  readonly environments: DeviceEnvironments;
}) {
  const { state, auth, environments } = options;
  const scope = yield* Effect.scope;
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  let account: AuthState = yield* auth.state;
  let accountName = Option.getOrUndefined(yield* auth.accountName);
  yield* auth.changes.pipe(
    Stream.runForEach((next) =>
      Effect.gen(function* () {
        account = next;
        accountName = Option.getOrUndefined(yield* auth.accountName);
        changed();
      }),
    ),
    Effect.forkIn(scope),
  );
  const unavailable: DeviceSwitchPhase = {
    phase: "off",
    problem: { from: "app", reason: "helper-unavailable" },
  };
  const notSaved = new DeviceSwitchError({ problem: "not-saved" });
  const revoke = (origin: string) =>
    environments.setLeftOn(origin, false).pipe(Effect.mapError(() => notSaved));
  const switches: DeviceSwitches = {
    current: () => ({
      ...withoutHelper(state),
      account: account === "signedIn" ? "signed-in" : "signed-out",
      ...(account === "signedIn" && accountName !== undefined ? { accountName } : {}),
      switches: environments.origins().map((origin) => {
        const { name, organization } = environments.names(origin);
        return {
          origin,
          host: hostOf(origin),
          ...(name === undefined ? {} : { name }),
          ...(organization === undefined ? {} : { organization }),
          switch: unavailable,
          channel: NO_CHANNEL,
          ...(environments.leftOn(origin) ? { consent: true as const } : {}),
        };
      }),
    }),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    stop: Effect.void,
    // No switch works without the helper, so the app's end has nothing to stop.
    appEnds: Effect.void,
    // On needs the helper; off revokes the consent, which needs nothing else.
    setSwitch: (origin, on) =>
      on
        ? Effect.fail(new DeviceSwitchError({ problem: "unavailable" }))
        : revoke(origin).pipe(Effect.ensuring(Effect.sync(changed))),
    addEnvironment: () => Effect.fail(new DeviceSwitchError({ problem: "unavailable" })),
    removeEnvironment: (origin) =>
      environments.remove(origin).pipe(
        Effect.mapError(() => notSaved),
        Effect.ensuring(Effect.sync(changed)),
      ),
    signOut: Effect.gen(function* () {
      let allRevoked = true;
      for (const origin of environments.origins()) {
        if (Exit.isFailure(yield* Effect.exit(revoke(origin)))) allRevoked = false;
      }
      const signedOut = yield* Effect.result(auth.signOut);
      // The window shows the account as it is now, not after the change reaches it.
      account = yield* auth.state;
      accountName = Option.getOrUndefined(yield* auth.accountName);
      changed();
      if (!allRevoked || Result.isFailure(signedOut)) return yield* notSaved;
    }).pipe(Effect.withSpan("DeviceSwitches.withoutDevice.signOut")),
    pageShown: () => {},
  };
  return switches;
});
