import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Semaphore from "effect/Semaphore";

import type { AuthClientShape } from "./AuthClient.ts";

// The window's sign-in, taken over from the app's with one POST in the window's partition: Lazurio
// Auth answers with its cookies of the same session (docs/adr/0002, point 4). They do not outlive
// a restart, so it runs at each start. A file, the mark, names the session whose sign-in the
// window may hold: a sign-out clears only such a window, and any other keeps its own sign-in.

// How long a start or a page's visit waits for one hand-over, the token's refresh included; the
// page then signs in as before.
export const HANDOVER_WITHIN = Duration.seconds(5);

// The one more try after a 503 (Auth's contract: try again later).
export const AGAIN_AFTER_UNAVAILABLE = Duration.minutes(1);

// In userData: the session whose sign-in the window holds, or a sign-out that has yet to clear it.
export const WINDOW_SESSION_FILE = "window-sign-in";
// No session's id is this: those are 43 characters of base64url.
const SIGN_OUT_PENDING = "sign-out-pending";

// The window partition's fetch (Electron's session.fetch): its cookies go and come with the request.
export type PartitionFetch = (url: string, init: RequestInit) => Promise<Response>;

// What one hand-over came to: the window signed in (204); Auth refused the app's token (401), so the
// person signs in again; Auth could not sign the cookie (503), worth one more try; or nothing to
// do, as without the scope, without an answer, or before the issuer routes the hand-over (404).
export type Outcome = "handed" | "refused" | "unavailable" | "not-handed";

// The window's partition: whether it holds Auth's cookie of a session, and its cookies removed and
// counted, or its whole storage removed.
interface WindowPartition {
  readonly signedIn: () => Promise<boolean>;
  readonly clearCookies: () => Promise<void>;
  readonly cookiesLeft: () => Promise<number>;
  readonly clearAll: () => Promise<void>;
}

export interface WindowRequest {
  readonly url: string;
  readonly method: string;
  readonly resourceType: string;
}

export interface WindowSignInOptions {
  readonly auth: Pick<
    AuthClientShape,
    "sessionId" | "sessionHandoverGranted" | "authorizationEndpoint" | "sessionHandover"
  >;
  readonly fetch: PartitionFetch;
  readonly partition: WindowPartition;
  // Where the mark lives (WINDOW_SESSION_FILE).
  readonly markPath: string;
  // Hears of every hand-over's outcome, one tried again later included.
  readonly settled: (outcome: Outcome) => Effect.Effect<void>;
}

export interface WindowSignIn {
  // One hand-over, and after a 503 one more a minute later in the background; never a third.
  // Never fails: the window's pages then sign in as before.
  readonly handOver: Effect.Effect<Outcome>;
  // Takes the sign-in of a session that ended out of the window. Does nothing to a window the app
  // never signed in, or whose session still runs.
  readonly takeOut: Effect.Effect<void>;
  // A request of the window to Lazurio Auth, before it goes: a page's visit of Auth's sign-in in a
  // window without its cookie waits for one hand-over. Returns within HANDOVER_WITHIN.
  readonly beforeRequest: (request: WindowRequest) => Effect.Effect<void>;
}

// Whether a request is the window's own visit of Lazurio Auth's authorization endpoint, where Auth
// shows its sign-in to a window without the session's cookie. Such a visit waits for one hand-over
// and then goes on with its cookie, once per visit, so nothing repeats (the coordinator of Lazurio
// App, 5. 12.); the page is never refused.
export const isSignInVisit = (request: WindowRequest, authorizationEndpoint: string): boolean => {
  if (!isPageLoad(request)) return false;
  const url = URL.parse(request.url);
  const endpoint = URL.parse(authorizationEndpoint);
  return (
    url !== null &&
    endpoint !== null &&
    url.origin === endpoint.origin &&
    url.pathname === endpoint.pathname
  );
};

const isPageLoad = (request: WindowRequest): boolean =>
  request.method === "GET" && request.resourceType === "mainFrame";

export const make = Effect.fn("WindowSignIn.make")(function* (options: WindowSignInOptions) {
  const { auth, partition, markPath } = options;
  const fileSystem = yield* FileSystem.FileSystem;
  const scope = yield* Effect.scope;
  // One hand-over or removal at a time, so a late answer never signs a cleared window in again.
  const lock = yield* Semaphore.make(1);
  // The session whose hand-over Auth refused: a page's visit does not ask again for it.
  let refusedFor: string | undefined;

  // The mark; one that cannot be read counts as a sign-out still to clear.
  const readMark = fileSystem.exists(markPath).pipe(
    Effect.flatMap((exists) =>
      exists ? fileSystem.readFileString(markPath).pipe(Effect.asSome) : Effect.succeedNone,
    ),
    Effect.orElseSucceed(() => Option.some(SIGN_OUT_PENDING)),
  );
  const writeMark = (text: string) =>
    fileSystem.writeFileString(markPath, text).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  const removeMark = fileSystem.remove(markPath, { force: true }).pipe(Effect.ignore);

  // How many cookies the window has left after the step, none when it failed.
  const leftAfter = (step: () => Promise<void>) =>
    Effect.tryPromise({
      try: () => step().then(() => partition.cookiesLeft()),
      catch: () => "failed" as const,
    }).pipe(Effect.option);

  // Every cookie goes (Auth's, the Overview's, the Environments' gateways', the modules'): the
  // session lives on for the browser, and an old cookie would sign the window in again. When one
  // stays, the whole storage goes; when that fails too, the mark stays for the next attempt.
  // Whether the window holds nothing of an ended session. Callers hold the lock.
  const takeOut = Effect.gen(function* () {
    const mark = yield* readMark;
    if (Option.isNone(mark)) return true;
    const current = yield* auth.sessionId;
    if (Option.isSome(current) && current.value === mark.value) return true;
    yield* writeMark(SIGN_OUT_PENDING);
    const cookies = yield* leftAfter(partition.clearCookies);
    if (Option.getOrUndefined(cookies) === 0) {
      yield* removeMark;
      yield* Effect.logInfo("auth: the window's sign-in taken out");
      return true;
    }
    yield* Effect.logWarning("auth: the window's sign-in stayed, so its whole storage goes", {
      left: Option.getOrElse(cookies, () => "unknown"),
    });
    const all = yield* leftAfter(partition.clearAll);
    if (Option.getOrUndefined(all) === 0) {
      yield* removeMark;
      yield* Effect.logInfo("auth: the window's sign-in taken out with its whole storage");
      return true;
    }
    yield* Effect.logError("auth: the window's storage stayed; the next start clears it first");
    return false;
  });

  // The POST's status: no body, no query and no Origin, as the main process sends none.
  const post = (url: string, token: Redacted.Redacted<string>) =>
    Effect.tryPromise({
      try: (signal) =>
        options
          .fetch(url, {
            method: "POST",
            credentials: "include",
            redirect: "error",
            headers: { authorization: `Bearer ${Redacted.value(token)}` },
            // A hand-over given up is cut off, so its late answer sets no cookie.
            signal,
          })
          .then((response) => response.status),
      // Lazurio Auth out of reach: the same as no answer.
      catch: () => "unreachable" as const,
    });

  // Callers hold the lock.
  const handOverOnce = Effect.gen(function* () {
    const current = Option.getOrUndefined(yield* auth.sessionId);
    if (current === undefined) return "not-handed" as const;
    let mark = yield* readMark;
    // A sign-out that could not clear the window comes first; its cookies are another session's.
    if (Option.isSome(mark) && mark.value === SIGN_OUT_PENDING) {
      if (!(yield* takeOut)) return "not-handed" as const;
      mark = Option.none();
    }
    // A new sign-in without a sign-out: the window stays the person's, now with this session.
    if (Option.isSome(mark) && mark.value !== current) yield* writeMark(current);
    if (!(yield* auth.sessionHandoverGranted)) return "not-handed" as const;
    const started = yield* Effect.gen(function* () {
      // The refresh runs on when the time is up: cut off, it could lose a rotated refresh token.
      const asking = yield* auth.sessionHandover.pipe(
        Effect.orElseSucceed(() => Option.none<never>()),
        Effect.forkIn(scope),
      );
      const handover = yield* Fiber.join(asking);
      if (Option.isNone(handover)) return "no token" as const;
      if (Option.isNone(mark) && !(yield* writeMark(current))) return "not marked" as const;
      return yield* post(handover.value.url, handover.value.token);
    }).pipe(Effect.timeoutOption(HANDOVER_WITHIN), Effect.option, Effect.map(Option.flatten));
    const answer = Option.getOrElse(started, () => "no answer" as const);
    // An answer other than 204 set no cookie, so a window never handed over stays unmarked.
    if (typeof answer === "number" && answer !== 204 && Option.isNone(mark)) yield* removeMark;
    if (answer === 204) {
      refusedFor = undefined;
      yield* Effect.logInfo("auth: the window's sign-in handed over");
      return "handed" as const;
    }
    yield* Effect.logWarning("auth: the window's sign-in was not handed over", { answer });
    if (answer === 401) {
      refusedFor = current;
      return "refused" as const;
    }
    return answer === 503 ? ("unavailable" as const) : ("not-handed" as const);
  });

  const handOver = Effect.gen(function* () {
    const first: Outcome = yield* lock.withPermits(1)(handOverOnce);
    yield* options.settled(first);
    if (first === "unavailable") {
      yield* Effect.sleep(AGAIN_AFTER_UNAVAILABLE).pipe(
        Effect.andThen(lock.withPermits(1)(handOverOnce)),
        Effect.flatMap(options.settled),
        Effect.forkIn(scope),
      );
    }
    return first;
  }).pipe(Effect.withSpan("WindowSignIn.handOver"));

  const visited = Effect.fn("WindowSignIn.visited")(function* (request: WindowRequest) {
    if (!(yield* auth.sessionHandoverGranted)) return;
    const endpoint = yield* auth.authorizationEndpoint;
    if (Option.isNone(endpoint) || !isSignInVisit(request, endpoint.value)) return;
    const outcome = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        if (refusedFor !== undefined && refusedFor === Option.getOrUndefined(yield* auth.sessionId))
          return Option.none<Outcome>();
        const signedIn = yield* Effect.tryPromise({
          try: () => partition.signedIn(),
          catch: () => "not read" as const,
        }).pipe(Effect.orElseSucceed(() => false));
        if (signedIn) return Option.none<Outcome>();
        yield* Effect.logInfo(
          "auth: the window visits Lazurio Auth's sign-in, so it takes the app's",
        );
        return Option.some<Outcome>(yield* handOverOnce);
      }),
    );
    if (Option.isSome(outcome)) yield* options.settled(outcome.value);
  });

  return {
    handOver,
    takeOut: lock
      .withPermits(1)(takeOut)
      .pipe(Effect.asVoid, Effect.withSpan("WindowSignIn.takeOut")),
    beforeRequest: (request) =>
      isPageLoad(request)
        ? visited(request).pipe(
            Effect.forkIn(scope),
            Effect.flatMap(Fiber.join),
            Effect.timeoutOption(HANDOVER_WITHIN),
            Effect.asVoid,
          )
        : Effect.void,
  } satisfies WindowSignIn;
});
