import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import type { NetworksProblem, NetworksProblemCode } from "../shared/networkBar.ts";
import type {
  AuthClientShape,
  AuthUnreachableError,
  DirectoryNetwork,
  NetworkDirectoryError,
  SignedOutError,
} from "./AuthClient.ts";
import { OVERVIEW_HOST } from "./Navigation.ts";
import * as TailnetDirectory from "./TailnetDirectory.ts";

// The person's networks from Lazurio Auth (Auth's docs/network-directory-read.md, task 644): read
// at each sign-in, kept as the last complete list so a connected computer needs Auth only for a
// change. Being listed grants nothing; TailnetDirectory still takes only Lazurio's domains.

// The networks Auth answers without `domains`.
export const unroutable = (networks: ReadonlyArray<DirectoryNetwork>): ReadonlyArray<string> =>
  networks
    .filter((network) => network.domains === undefined || network.domains.length === 0)
    .map((network) => network.tailnet);

// How the app routes each network of a read (Auth's docs/network-directory-read.md, Required
// consumer proof): by the domains it answers; an Organization's network answered without them by
// the one suffix of its control server, which must be exactly `headscale.<label>.lazurio.io`; and
// any other network without them, a personal one too, is left out. The others are used.
export interface Routed {
  readonly networks: ReadonlyArray<DirectoryNetwork>;
  readonly byControlServer: ReadonlyArray<string>;
  readonly skipped: ReadonlyArray<string>;
}

export const routed = (networks: ReadonlyArray<DirectoryNetwork>): Routed => {
  const used: Array<DirectoryNetwork> = [];
  const byControlServer: Array<string> = [];
  const skipped: Array<string> = [];
  for (const network of networks) {
    if (network.domains !== undefined && network.domains.length > 0) {
      used.push(network);
      continue;
    }
    const suffix =
      network.personal === true
        ? undefined
        : TailnetDirectory.controlServerSuffix(network.controlUrl);
    if (suffix === undefined) {
      skipped.push(network.tailnet);
    } else {
      used.push({ ...network, domains: [suffix] });
      byControlServer.push(network.tailnet);
    }
  }
  return { networks: used, byControlServer, skipped };
};

// The names that occur more than once in a read: such a list is never taken.
const twice = (networks: ReadonlyArray<DirectoryNetwork>): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const { tailnet } of networks) {
    if (seen.has(tailnet)) repeated.add(tailnet);
    seen.add(tailnet);
  }
  return [...repeated];
};

// Starts the app again for a new list only once no agent works, or may (work not confirmed ended
// counts), as SettingWatch waits; `restart` is the app's one restart for the run.
export const restartWhenIdle = (
  agentWorks: () => boolean,
  restart: Effect.Effect<void>,
  every: Duration.Input = "5 seconds",
): Effect.Effect<void> =>
  Effect.suspend(() => (agentWorks() ? Effect.fail("agent works" as const) : Effect.void)).pipe(
    Effect.retry(Schedule.spaced(every)),
    Effect.andThen(restart),
    Effect.ignore,
  );

// The directory's text in TailnetDirectory's form, sorted, so that the same networks give the same
// text.
export const textOf = (networks: ReadonlyArray<DirectoryNetwork>): string =>
  JSON.stringify(
    [...networks]
      .sort((a, b) => (a.tailnet < b.tailnet ? -1 : a.tailnet > b.tailnet ? 1 : 0))
      .map(({ tailnet, controlUrl, domains }) => ({ tailnet, controlUrl, domains: domains ?? [] })),
    null,
    2,
  );

// The last complete list, or none when the app has none yet or cannot read it.
export const readSaved = Effect.fn("NetworkDirectory.readSaved")(function* (path: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFileString(path).pipe(Effect.option);
});

export type ReadOutcome =
  | {
      readonly kind: "read";
      readonly byControlServer: ReadonlyArray<string>;
      readonly skipped: ReadonlyArray<string>;
      // The personal networks: Lazurio's operator approves their devices, not an Organization.
      readonly personal: ReadonlyArray<string>;
    }
  | { readonly kind: "needs-sign-in" }
  | { readonly kind: "not-read"; readonly problem: NetworksProblem };

const notRead = (
  code: NetworksProblemCode,
  details: { readonly status?: number; readonly tailnets?: ReadonlyArray<string> } = {},
): ReadOutcome => ({
  kind: "not-read",
  problem: {
    code,
    tailnets: details.tailnets ?? [],
    ...(details.status === undefined ? {} : { status: details.status }),
  },
});

export interface ReadOptions {
  readonly auth: AuthClientShape;
  readonly savedPath: string;
  // The text the running app took its tailnets from; none when they came from elsewhere.
  readonly inUse: Option.Option<string>;
  // Called once a list differs from the one in use and is saved: the app starts again with it.
  readonly changed: Effect.Effect<void>;
  readonly computer: string;
  // How the latest read went: read, or the session lacks the directory's scope (a sign-in from
  // before the app asked for it) and the person must sign in again, or not read for another reason.
  readonly onRead: (outcome: ReadOutcome) => Effect.Effect<void>;
  // Each time the window's front page enters the Overview (entersOverview): a moment to read again.
  readonly overviewEntered?: Stream.Stream<void>;
  // Tests only: the waits of READ_AGAIN_AFTER.
  readonly readAgainAfter?: ReadonlyArray<Duration.Input>;
  // Tests only: after each read is handled.
  readonly handled?: Effect.Effect<void>;
}

// How a failed read ends: a session without the directory's scope needs a new sign-in; anything
// else is not read, with Auth's reason and status.
const outcomeOfError = (
  error: NetworkDirectoryError | SignedOutError | AuthUnreachableError,
): ReadOutcome => {
  const status = error._tag === "SignedOutError" ? undefined : error.status;
  const details = status === undefined ? {} : { status };
  switch (error._tag) {
    case "NetworkDirectoryError":
      return error.reason === "scope-not-granted"
        ? { kind: "needs-sign-in" }
        : notRead(error.reason, details);
    case "AuthUnreachableError":
      return notRead("unreachable", details);
    case "SignedOutError":
      return notRead("unexpected");
  }
};

// Reads again 1 and 10 minutes after a sign-in or start, and after the last entry into the Overview
// (each wait follows the previous one): a new member's membership reaches Auth only once the
// Overview reads its catalog (Auth's docs/native-environment-catalog.md), which may be any time.
export const READ_AGAIN_AFTER: ReadonlyArray<Duration.Input> = ["1 minute", "9 minutes"];

const isOverview = (address: string): boolean => {
  const url = URL.parse(address);
  return url !== null && url.protocol === "https:" && url.host === OVERVIEW_HOST;
};

// Whether the window's front page entering the Overview is a moment to read again: a Dashboard page
// after a page that was not one, such as the Overview's sign-in at Lazurio Auth or an Environment.
// The page decides nothing and nothing is read from it.
export const entersOverview = (previous: string | undefined, next: string): boolean =>
  isOverview(next) && (previous === undefined || !isOverview(previous));

// One read of the person's networks, which saves the list it routes when it differs, an empty one
// too. A network without zones never keeps the others out (routed). A refusal, Auth out of reach, a
// name twice or an address outside Lazurio's domains keeps the last list. A read again after the
// sign-in reports only a list it took: its failure is logged and leaves the window as it was.
const readOnce = Effect.fn("NetworkDirectory.readOnce")(function* (
  options: ReadOptions,
  again: boolean,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const report = (outcome: ReadOutcome) =>
    again && outcome.kind !== "read" ? Effect.void : options.onRead(outcome);
  // The sign-in this read is for: a sign-out, or another sign-in, while it waits drops its list.
  const session = yield* options.auth.sessionId;
  const stillSignedIn = Effect.map(
    options.auth.sessionId,
    (now) => Option.isSome(session) && Option.isSome(now) && now.value === session.value,
  );
  const networks = yield* options.auth.networks.pipe(
    Effect.tapError((error) =>
      Effect.logWarning("network directory not read", { reason: error.message }).pipe(
        Effect.andThen(report(outcomeOfError(error))),
      ),
    ),
    Effect.option,
  );
  if (Option.isNone(networks)) return;
  const repeated = twice(networks.value);
  if (repeated.length > 0) {
    yield* Effect.logWarning("network directory refused whole: a name twice", {
      tailnets: repeated,
    });
    return yield* report(notRead("refused", { tailnets: repeated }));
  }
  const unsafe = networks.value.flatMap((network) => {
    const reason = TailnetDirectory.addressRefusalOf(network);
    return reason === undefined ? [] : [{ tailnet: network.tailnet, reason }];
  });
  if (unsafe.length > 0) {
    yield* Effect.logWarning("network directory refused whole", { refused: unsafe });
    return yield* report(notRead("refused", { tailnets: unsafe.map((entry) => entry.tailnet) }));
  }
  const routes = routed(networks.value);
  if (routes.byControlServer.length > 0) {
    yield* Effect.logInfo("network directory: routed by the control server's suffix", {
      tailnets: routes.byControlServer,
    });
  }
  if (routes.skipped.length > 0) {
    yield* Effect.logWarning("network directory: left out, without zones", {
      tailnets: routes.skipped,
    });
  }
  if (routes.networks.length === 0) {
    yield* Effect.logInfo("network directory: no network for this person");
  }
  const text = textOf(routes.networks);
  const directory = yield* TailnetDirectory.fromText(text, options.computer).pipe(Effect.option);
  if (Option.isNone(directory) || directory.value.refused.length > 0) {
    const refused = Option.match(directory, {
      onNone: () => [],
      onSome: (value) => value.refused,
    });
    yield* Effect.logWarning("network directory refused whole", { refused });
    return yield* report(notRead("refused", { tailnets: refused.map((entry) => entry.tailnet) }));
  }
  // The read counts as done only once the list is saved: a list that cannot be written is never
  // used, so the window says the read failed and offers it again. The list goes to a file of its
  // own first and then takes the old one's place, so a stop during the write leaves the last list
  // whole (Lazurio/lazurio-app#213).
  if (!(yield* stillSignedIn)) {
    return yield* Effect.logInfo("network directory dropped: signed out while it was read");
  }
  const saved = yield* readSaved(options.savedPath);
  if (Option.isNone(saved) || saved.value !== text) {
    const written = yield* Effect.gen(function* () {
      const next = `${options.savedPath}.new`;
      yield* fileSystem.makeDirectory(path.dirname(options.savedPath), { recursive: true });
      yield* fileSystem.remove(next, { force: true });
      yield* fileSystem.writeFileString(next, text);
      yield* fileSystem.rename(next, options.savedPath);
    }).pipe(
      Effect.tapError((error) => Effect.logWarning("network directory not saved", error)),
      Effect.option,
    );
    if (Option.isNone(written)) return yield* report(notRead("not-saved"));
    // A sign-out during the write cleared the folder before it: its list goes again.
    if (!(yield* stillSignedIn)) {
      yield* fileSystem.remove(options.savedPath, { force: true }).pipe(Effect.ignore);
      return yield* Effect.logInfo("network directory dropped: signed out while it was saved");
    }
    yield* Effect.logInfo("network directory saved", {
      tailnets: directory.value.tailnets.map((tailnet) => tailnet.tailnet),
    });
  }
  yield* options.onRead({
    kind: "read",
    byControlServer: routes.byControlServer,
    skipped: routes.skipped,
    personal: networks.value.flatMap(({ tailnet, personal }) =>
      personal === true ? [tailnet] : [],
    ),
  });
  if (Option.isNone(options.inUse) || options.inUse.value !== text) yield* options.changed;
});

// Reads the person's networks at each sign-in and at the start of a signed-in app, then again after
// READ_AGAIN_AFTER and whenever the window enters the Overview (options.overviewEntered), for as
// long as the app stays signed in. A sign-out stops the reads again; a new sign-in starts them over.
// Never in a loop: one read at a time, only at these moments.
export const follow = Effect.fn("NetworkDirectory.follow")(function* (options: ReadOptions) {
  const again = options.readAgainAfter ?? READ_AGAIN_AFTER;
  // A read at once, then the reads again of READ_AGAIN_AFTER; `false` for the sign-in's own read.
  const readsFrom = (readAgain: boolean) =>
    Stream.concat(
      Stream.succeed(readAgain),
      Stream.fromIterable(again).pipe(
        Stream.mapEffect((wait) => Effect.as(Effect.sleep(wait), true)),
      ),
    );
  // From the sign-in or start, and anew from each entry into the Overview, while signed in.
  const moments = options.auth.changes.pipe(
    Stream.switchMap((state) =>
      state === "signedIn"
        ? Stream.merge(
            Stream.succeed(false),
            (options.overviewEntered ?? Stream.never).pipe(Stream.as(true)),
          ).pipe(Stream.switchMap(readsFrom))
        : Stream.empty,
    ),
  );
  yield* moments.pipe(
    Stream.runForEach((readAgain) =>
      readOnce(options, readAgain).pipe(Effect.andThen(options.handled ?? Effect.void)),
    ),
    Effect.forkScoped,
  );
});
