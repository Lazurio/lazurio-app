import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import type {
  NetworkApproval,
  NetworkJoined,
  RegistrationProblem,
  RegistrationStep,
} from "../shared/bridge.ts";
import type { AuthClientShape } from "./AuthClient.ts";
import {
  loginAddressOf,
  register,
  type FlowResult,
  type RegistrationStore,
} from "./RegistrationFlow.ts";

// The app registers its own device in the person's networks (docs/adr/0011). A network may be
// registered without a click only in the run whose start found no state of its node, or within 10
// minutes of the person's click; the permission lives in memory only and ends for good as the
// confirmation goes out, the node runs, its address leaves the app or the account signs out.

// How long a click allows, of the computer's clock, so a sleep counts too.
const CLICK_ALLOWS = Duration.minutes(10);
// How long one permission holds the app's restarts at most.
const RESTART_HELD_FOR = Duration.minutes(2);
// The waits after tries that met no answer; the last one repeats.
const AGAIN_AFTER: ReadonlyArray<Duration.Input> = ["15 seconds", "45 seconds", "5 minutes"];

// A node that starts reports its address by itself; only then is it asked for one.
const OWN_ADDRESS_WITHIN = Duration.seconds(10);
const ASKED_ADDRESS_WITHIN = Duration.seconds(30);
const AUTH_WITHIN = Duration.seconds(30);
// A confirmed node starts to run within seconds; an unanswered confirmation waits less.
const RUNS_WITHIN = Duration.seconds(60);
const RUNS_AFTER_UNANSWERED_WITHIN = Duration.seconds(15);
// An address that changed during the walk is followed at once only so many times in a row.
const SUPERSEDED_AT_ONCE = 3;
// The control server's answer to a registration it no longer keeps.
const GONE = 410;

// What the helper says of a node (Tailnet.ts): its newest report counts.
export type NodeReport =
  | { readonly state: "needs-login"; readonly loginUrl: string }
  | { readonly state: "running"; readonly nodeKey: string }
  | { readonly state: "other" };

// The screen's part of a network's status (bridge.ts).
type RegistrationView =
  // The start's reply is not here yet, so nobody knows whether the node is a new one.
  | { readonly state: "starting" }
  | {
      readonly state: "needs-login";
      readonly step: RegistrationStep;
      readonly problem?: RegistrationProblem;
    }
  | {
      readonly state: "running";
      readonly approval: NetworkApproval;
      readonly personal?: true;
      readonly joined?: NetworkJoined;
    };

export interface RegistrationOptions {
  readonly networks: ReadonlyArray<{ readonly tailnet: string; readonly controlUrl: string }>;
  readonly auth: Pick<
    AuthClientShape,
    | "sessionId"
    | "accountName"
    | "registrationDirectory"
    | "sessionHandover"
    | "authorizationEndpoint"
  >;
  // Whether Lazurio Auth's answer lets this build register by itself (RegistrationSwitch).
  readonly allowed: (answered: Option.Option<unknown>) => boolean;
  // Asks the running node for a new address (the helper's RequestLogin); whether it was asked.
  readonly requestLogin: (tailnet: string) => Effect.Effect<boolean>;
  readonly openStore: (tailnet: string) => RegistrationStore;
  readonly restarts: { readonly hold: Effect.Effect<void>; readonly release: Effect.Effect<void> };
  // Names the networks this device joined once none is left to register.
  readonly joined: (tailnets: ReadonlyArray<string>) => Effect.Effect<void>;
}

export interface DeviceRegistration {
  // The reply to a node's start: whether it had no state at all before.
  readonly started: (tailnet: string, hadNoState: boolean) => void;
  readonly reported: (tailnet: string, report: NodeReport) => void;
  // A page of the network answered this device.
  readonly answered: (tailnet: string) => void;
  // The personal networks of the latest list from Lazurio Auth.
  readonly personal: (tailnets: ReadonlyArray<string>) => void;
  // The person's click: every network that waits for one, and a failed one again.
  readonly connect: Effect.Effect<void>;
  // The newest address of a node that waits, for the clipboard or the browser. From here on only a
  // click lets the app register the node by itself, as somebody may use the address elsewhere.
  readonly leaveApp: (tailnet: string) => Effect.Effect<Option.Option<string>>;
  readonly hasAddress: (tailnet: string) => boolean;
  // The account signed in, or its sign-in was renewed: what waited for it goes on.
  readonly signedIn: () => void;
  // The account signs out or its networks go: every permission ends and a walk under way stops.
  readonly endAll: () => void;
  readonly view: (tailnet: string) => RegistrationView | undefined;
  // Calls the listener after every change of a view.
  readonly subscribe: (listener: () => void) => () => void;
}

type Permission =
  // The run whose start found no state of the node: without a limit of time.
  { readonly by: "new-node" } | { readonly by: "click"; readonly at: number };

interface Network {
  readonly tailnet: string;
  readonly controlUrl: string;
  // The start's reply came.
  known: boolean;
  report: NodeReport;
  // The newest safe address; none while the node waits without one.
  address: Option.Option<string>;
  // The last address the control server no longer knew; the node may go on reporting it.
  forgotten: Option.Option<string>;
  // The address came after the last click, which asks for a new one.
  fresh: boolean;
  permission: Option.Option<Permission>;
  // The new node's permission ended before it could be given: the node ran or its address left.
  spent: boolean;
  // The key of the registration the node ran with last.
  ranWith: Option.Option<string>;
  underWay: boolean;
  // A walk went to the control server for this wait of the node.
  walked: boolean;
  confirmed: boolean;
  problem: Option.Option<RegistrationProblem>;
  notBefore: number;
  failures: number;
  superseded: number;
  personal: boolean;
  joined: Option.Option<NetworkJoined>;
  approval: NetworkApproval;
  endHold: Option.Option<Deferred.Deferred<void>>;
}

const BROWSER_ONLY: ReadonlySet<RegistrationProblem> = new Set(["switched-off", "not-listed"]);

const sameControlServer = (one: string, other: string): boolean => {
  const [left, right] = [URL.parse(one), URL.parse(other)];
  return left !== null && right !== null && left.href === right.href;
};

// How a try ended for the network: done, again later, or a problem that ends the permission.
type Outcome =
  | { readonly next: "done" }
  | { readonly next: "again"; readonly problem?: RegistrationProblem }
  | { readonly next: "at-once" }
  | { readonly next: "sign-in" }
  | { readonly next: "ends"; readonly problem: RegistrationProblem };

export const make = Effect.fn("DeviceRegistration.make")(function* (options: RegistrationOptions) {
  const { auth } = options;
  const services = yield* Effect.context<never>();
  const scope = yield* Effect.scope;
  const networks = new Map<string, Network>(
    options.networks.map(({ tailnet, controlUrl }) => [
      tailnet,
      {
        tailnet,
        controlUrl,
        known: false,
        report: { state: "other" },
        address: Option.none(),
        forgotten: Option.none(),
        fresh: false,
        permission: Option.none(),
        spent: false,
        ranWith: Option.none(),
        underWay: false,
        walked: false,
        confirmed: false,
        problem: Option.none(),
        notBefore: 0,
        failures: 0,
        superseded: 0,
        personal: false,
        joined: Option.none(),
        approval: "unknown",
        endHold: Option.none(),
      },
    ]),
  );
  const listeners = new Set<() => void>();
  // One token stands for any number of changes the worker has not looked at.
  const wake = yield* Queue.sliding<void>(1);
  const changed = () => {
    Queue.offerUnsafe(wake, undefined);
    for (const listener of listeners) listener();
  };
  // Ends the walk under way at once.
  let stopWalk: Option.Option<Deferred.Deferred<void>> = Option.none();
  const joinedNow = new Set<string>();

  const waits = (network: Network): boolean => network.report.state === "needs-login";
  const live = (network: Network, now: number): boolean =>
    Option.match(network.permission, {
      onNone: () => false,
      // A clock set back ends a click's permission too: nobody knows how long ago it was.
      onSome: (permission) =>
        permission.by === "new-node" ||
        (now >= permission.at && now - permission.at < Duration.toMillis(CLICK_ALLOWS)),
    });

  const endPermission = (network: Network) => {
    network.permission = Option.none();
    if (Option.isSome(network.endHold)) Deferred.doneUnsafe(network.endHold.value, Effect.void);
    network.endHold = Option.none();
  };
  const permit = (network: Network, permission: Permission) => {
    endPermission(network);
    network.permission = Option.some(permission);
    network.problem = Option.none();
    network.failures = 0;
    network.superseded = 0;
    network.notBefore = 0;
    const end = Deferred.makeUnsafe<void>();
    network.endHold = Option.some(end);
    Effect.runForkWith(services)(
      Effect.acquireUseRelease(
        options.restarts.hold,
        () => Deferred.await(end).pipe(Effect.timeoutOption(RESTART_HELD_FOR)),
        () => options.restarts.release,
      ).pipe(Effect.forkIn(scope, { startImmediately: true })),
    );
  };

  const reported = (tailnet: string, report: NodeReport) => {
    const network = networks.get(tailnet);
    if (network === undefined) return;
    network.report = report;
    network.address =
      report.state === "needs-login"
        ? loginAddressOf(report.loginUrl, network.controlUrl).pipe(
            Option.filter((address) => address !== Option.getOrUndefined(network.forgotten)),
          )
        : Option.none();
    if (Option.isSome(network.address)) network.fresh = true;
    if (report.state === "running") {
      endPermission(network);
      network.spent = true;
      network.problem = Option.none();
      if (Option.getOrUndefined(network.ranWith) !== report.nodeKey) {
        // Another registration: what the app knew of the one before says nothing of it.
        network.approval = "unknown";
        // Without the app's own confirmation nobody here can tell whose account confirmed it.
        network.joined =
          network.walked && !network.confirmed && !network.underWay
            ? Option.some({ by: "unknown" })
            : Option.none();
        network.ranWith = Option.some(report.nodeKey);
      }
    } else if (report.state === "needs-login" && Option.isSome(network.ranWith)) {
      // The node ran and lost its registration: only a click brings it back.
      network.ranWith = Option.none();
      network.joined = Option.none();
      network.approval = "unknown";
      network.confirmed = false;
      network.walked = false;
    }
    changed();
  };

  // A step's answer from Lazurio Auth; the refresh of a token runs on when the time is up, since
  // cut off it could lose a rotated refresh token.
  const fromAuth = <A, E>(asked: Effect.Effect<A, E>) =>
    asked.pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join), Effect.timeoutOption(AUTH_WITHIN));

  // Waits until the network's state fits, at most for the time; whether it does.
  const until = (fits: () => boolean, within: Duration.Duration) =>
    Effect.callback<void>((resume) => {
      const look = () => {
        if (!fits()) return;
        listeners.delete(look);
        resume(Effect.void);
      };
      listeners.add(look);
      look();
      return Effect.sync(() => {
        listeners.delete(look);
      });
    }).pipe(Effect.timeoutOption(within), Effect.map(Option.isSome));

  // The node's address: its own report's, or after a click and for a node that lost its own the
  // answer to a request.
  const addressOf = Effect.fn("DeviceRegistration.addressOf")(function* (network: Network) {
    const here = () => network.fresh && Option.isSome(network.address);
    const settled = () => here() || !waits(network);
    const byItself = Option.exists(network.permission, ({ by }) => by === "new-node");
    if (byItself && (yield* until(settled, OWN_ADDRESS_WITHIN))) return network.address;
    if (!here()) {
      yield* options.requestLogin(network.tailnet);
      yield* until(settled, ASKED_ADDRESS_WITHIN);
    }
    return here() ? network.address : Option.none<string>();
  });

  const running = (network: Network) => () => network.report.state === "running";

  const outcomeOf = Effect.fn("DeviceRegistration.outcomeOf")(function* (
    network: Network,
    result: FlowResult,
    account: string,
  ) {
    const sent =
      result.end === "confirmed" ||
      result.end === "unanswered" ||
      ("sent" in result && result.sent === true);
    yield* Effect.logInfo("registration: the walk ended", {
      tailnet: network.tailnet,
      end: result.end,
      ...("step" in result ? { step: result.step } : {}),
      ...("reason" in result ? { why: result.reason } : {}),
      ...("status" in result && result.status !== undefined ? { status: result.status } : {}),
    });
    if (sent) {
      if (result.end === "confirmed") network.confirmed = true;
      const runs = yield* until(
        running(network),
        result.end === "confirmed" ? RUNS_WITHIN : RUNS_AFTER_UNANSWERED_WITHIN,
      );
      if (!runs) return { next: "ends", problem: "not-finished" } satisfies Outcome;
      if (result.end === "confirmed") {
        network.joined = Option.some({ by: "account", name: account });
        joinedNow.add(network.tailnet);
      } else network.joined = Option.some({ by: "unknown" });
      return { next: "done" } satisfies Outcome;
    }
    if (running(network)()) {
      network.joined = Option.some({ by: "unknown" });
      return { next: "done" } satisfies Outcome;
    }
    switch (result.end) {
      case "failed":
        return { next: "again", problem: "unreachable" } satisfies Outcome;
      case "stopped":
        return { next: "at-once" } satisfies Outcome;
      case "refused":
        // Lazurio Auth no longer takes the session: a new sign-in goes on with the same permission.
        return result.signIn === true
          ? ({ next: "sign-in" } satisfies Outcome)
          : ({ next: "ends", problem: "refused" } satisfies Outcome);
    }
  });

  // One try for one network, from the list of networks to a running node.
  const attempt = Effect.fn("DeviceRegistration.attempt")(function* (network: Network) {
    const session = yield* auth.sessionId;
    if (Option.isNone(session)) return { next: "sign-in" } satisfies Outcome;
    const address = yield* addressOf(network);
    if (Option.isNone(address)) {
      return { next: "again", problem: "unreachable" } satisfies Outcome;
    }
    // Read right before each registration, so a switch turned off or a membership that ended counts
    // at once, also in an app that has run for days.
    const read = yield* fromAuth(auth.registrationDirectory).pipe(
      Effect.map(
        Option.match({
          onNone: () => ({ failed: "again" }) as const,
          onSome: (directory) => ({ directory }) as const,
        }),
      ),
      Effect.catch((error) =>
        Effect.logWarning("registration: networks not read", { reason: error.message }).pipe(
          Effect.as({
            failed:
              error._tag === "SignedOutError" ||
              (error._tag === "NetworkDirectoryError" &&
                (error.reason === "scope-not-granted" || error.reason === "unauthorized"))
                ? ("sign-in" as const)
                : ("again" as const),
          }),
        ),
      ),
    );
    if ("failed" in read) {
      return read.failed === "sign-in"
        ? ({ next: "sign-in" } satisfies Outcome)
        : ({ next: "again", problem: "unreachable" } satisfies Outcome);
    }
    if (!options.allowed(read.directory.appRegistration)) {
      return { next: "ends", problem: "switched-off" } satisfies Outcome;
    }
    const named = read.directory.networks.filter(({ tailnet }) => tailnet === network.tailnet);
    const [listed] = named;
    if (
      listed === undefined ||
      named.length !== 1 ||
      !sameControlServer(listed.controlUrl, network.controlUrl)
    ) {
      return { next: "ends", problem: "not-listed" } satisfies Outcome;
    }
    network.personal = listed.personal === true;
    const endpoint = yield* fromAuth(auth.authorizationEndpoint).pipe(Effect.map(Option.flatten));
    const handover = yield* fromAuth(auth.sessionHandover).pipe(
      Effect.map(Option.getOrElse(() => "no answer" as const)),
      Effect.catch((error) =>
        Effect.succeed(
          error._tag === "SignedOutError" ? Option.none<never>() : ("no answer" as const),
        ),
      ),
    );
    if (Option.isNone(endpoint) || handover === "no answer") {
      return { next: "again", problem: "unreachable" } satisfies Outcome;
    }
    // A sign-in from before Lazurio Auth offered the hand-over: a new one has it.
    if (Option.isNone(handover)) return { next: "sign-in" } satisfies Outcome;
    const account = Option.getOrElse(yield* auth.accountName, () => "");

    const store = options.openStore(network.tailnet);
    network.walked = true;
    const result = yield* register({
      controlUrl: network.controlUrl,
      loginUrl: address.value,
      authorizationEndpoint: endpoint.value,
      handover: handover.value,
      store,
      beforeConfirmation: Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const current = yield* auth.sessionId;
        if (!live(network, now)) return Option.some("permission-ended");
        if (Option.getOrUndefined(current) !== session.value) return Option.some("other-session");
        if (Option.getOrUndefined(network.address) !== address.value) {
          return Option.some("newer-address");
        }
        endPermission(network);
        network.spent = true;
        return Option.none();
      }),
    }).pipe(
      Effect.ensuring(
        store.clear.pipe(
          Effect.orElseSucceed(() => -1),
          Effect.tap((left) =>
            left === 0
              ? Effect.void
              : Effect.logError("registration: the network's cookies stayed", {
                  tailnet: network.tailnet,
                }),
          ),
        ),
      ),
    );
    // A registration lives for 15 minutes at the control server, and a person's sign-in or a sleep
    // may take longer. Nothing was confirmed, so the node's next address goes on.
    if (
      result.end === "refused" &&
      result.step === "register" &&
      result.status === GONE &&
      waits(network)
    ) {
      network.forgotten = address;
      if (Option.getOrUndefined(network.address) === address.value) {
        network.address = Option.none();
      }
      return { next: "at-once" } satisfies Outcome;
    }
    // A refusal of an address the node has already replaced says nothing of the newest one.
    if (
      result.end === "refused" &&
      result.sent !== true &&
      waits(network) &&
      Option.getOrUndefined(network.address) !== address.value
    ) {
      return { next: "at-once" } satisfies Outcome;
    }
    return yield* outcomeOf(network, result, account);
  });

  const settle = (network: Network, outcome: Outcome, now: number) => {
    const again = (problem: RegistrationProblem | undefined) => {
      const wait = AGAIN_AFTER[Math.min(network.failures, AGAIN_AFTER.length - 1)] ?? "5 minutes";
      network.failures += 1;
      network.notBefore = now + Duration.toMillis(wait);
      if (problem !== undefined && waits(network)) network.problem = Option.some(problem);
    };
    switch (outcome.next) {
      case "done":
        network.problem = Option.none();
        return;
      case "again":
        return again(outcome.problem);
      case "at-once":
        network.superseded += 1;
        if (network.superseded > SUPERSEDED_AT_ONCE) again("unreachable");
        return;
      // The permission waits for the account: signedIn goes on with it.
      case "sign-in":
        network.notBefore = Number.POSITIVE_INFINITY;
        network.problem = Option.some("sign-in");
        return;
      case "ends":
        endPermission(network);
        network.spent = true;
        // A node that came to run meanwhile has nothing left to say of the try.
        if (network.report.state !== "running") network.problem = Option.some(outcome.problem);
    }
  };

  // The registrations go one after another: what waits longest without a failure comes first.
  const work = Effect.gen(function* () {
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      let expired = false;
      for (const network of networks.values()) {
        if (Option.isSome(network.permission) && !live(network, now)) {
          endPermission(network);
          expired = true;
        }
      }
      if (expired) changed();
      const allowed = [...networks.values()].filter(
        (network) => network.known && waits(network) && live(network, now),
      );
      const next = allowed
        .filter((network) => network.notBefore <= now)
        .toSorted((a, b) => a.failures - b.failures)[0];
      if (next === undefined) {
        if (joinedNow.size > 0) {
          const names = [...joinedNow];
          joinedNow.clear();
          yield* options.joined(names);
          continue;
        }
        const times = allowed.flatMap((network) => [
          network.notBefore,
          ...Option.match(network.permission, {
            onNone: () => [],
            onSome: (permission) =>
              permission.by === "click" ? [permission.at + Duration.toMillis(CLICK_ALLOWS)] : [],
          }),
        ]);
        const until = Math.min(...times);
        const woken = Queue.take(wake);
        yield* Number.isFinite(until)
          ? woken.pipe(Effect.timeoutOption(Duration.millis(Math.max(1, until - now))))
          : woken;
        continue;
      }
      const stop = yield* Deferred.make<void>();
      stopWalk = Option.some(stop);
      next.underWay = true;
      changed();
      const outcome = yield* attempt(next).pipe(
        Effect.asSome,
        Effect.raceFirst(Deferred.await(stop).pipe(Effect.as(Option.none<Outcome>()))),
      );
      stopWalk = Option.none();
      next.underWay = false;
      if (Option.isSome(outcome)) settle(next, outcome.value, yield* Clock.currentTimeMillis);
      changed();
    }
  });
  yield* work.pipe(Effect.forkIn(scope));

  return {
    started: (tailnet, hadNoState) => {
      const network = networks.get(tailnet);
      if (network === undefined) return;
      network.known = true;
      // The node's own report, or the person with its address, may have come before the reply.
      if (hadNoState && !network.spent) permit(network, { by: "new-node" });
      changed();
    },
    reported,
    answered: (tailnet) => {
      const network = networks.get(tailnet);
      if (network?.report.state !== "running" || network.approval === "open") return;
      network.approval = "open";
      changed();
    },
    personal: (tailnets) => {
      for (const network of networks.values()) {
        network.personal = tailnets.includes(network.tailnet);
      }
      changed();
    },
    connect: Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis;
      for (const network of networks.values()) {
        if (!network.known || !waits(network) || network.underWay) continue;
        if (Option.exists(network.permission, ({ by }) => by === "new-node")) {
          network.problem = Option.none();
          network.notBefore = 0;
          continue;
        }
        network.fresh = false;
        permit(network, { by: "click", at });
      }
      changed();
    }),
    leaveApp: Effect.fn("DeviceRegistration.leaveApp")(function* (tailnet) {
      const network = networks.get(tailnet);
      if (network === undefined || !waits(network)) return Option.none<string>();
      // The confirmation is out or about to go: the address is of no more use to a person.
      if (network.underWay && Option.isNone(network.permission)) return Option.none<string>();
      endPermission(network);
      network.spent = true;
      // The person sees whose account confirms it in the browser, so the app has no doubt to tell.
      network.walked = false;
      if (network.underWay && Option.isSome(stopWalk)) {
        Deferred.doneUnsafe(stopWalk.value, Effect.void);
      }
      changed();
      if (Option.isNone(network.address)) {
        yield* options.requestLogin(tailnet);
        yield* until(() => Option.isSome(network.address), ASKED_ADDRESS_WITHIN);
      }
      return network.address;
    }),
    hasAddress: (tailnet) => Option.isSome(networks.get(tailnet)?.address ?? Option.none()),
    signedIn: () => {
      for (const network of networks.values()) {
        if (Option.isNone(network.permission)) continue;
        network.problem = Option.none();
        network.notBefore = 0;
      }
      changed();
    },
    endAll: () => {
      for (const network of networks.values()) {
        endPermission(network);
        network.spent = true;
      }
      if (Option.isSome(stopWalk)) Deferred.doneUnsafe(stopWalk.value, Effect.void);
      changed();
    },
    view: (tailnet) => {
      const network = networks.get(tailnet);
      if (network === undefined) return undefined;
      switch (network.report.state) {
        case "other":
          return undefined;
        case "running":
          return {
            state: "running",
            approval: network.approval,
            ...(network.personal ? { personal: true as const } : {}),
            ...Option.match(network.joined, {
              onNone: () => ({}),
              onSome: (joined) => ({ joined }),
            }),
          };
        case "needs-login": {
          if (!network.known) return { state: "starting" };
          const problem = Option.getOrUndefined(network.problem);
          if (problem === undefined) {
            return {
              state: "needs-login",
              step: network.underWay || Option.isSome(network.permission) ? "connecting" : "click",
            };
          }
          return {
            state: "needs-login",
            step: BROWSER_ONLY.has(problem) ? "browser" : "failed",
            problem,
          };
        }
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } satisfies DeviceRegistration;
});
