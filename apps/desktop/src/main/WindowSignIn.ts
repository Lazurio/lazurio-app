import * as Clock from "effect/Clock";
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

// What a clearing of the window came to: it runs, the ended session's cookies stayed, or the window
// holds nothing of an ended session. Until "free" the window loads nothing and shows no page.
export type Hold = "clearing" | "stayed" | "free";

export interface WindowRequest {
  readonly url: string;
  readonly method: string;
  readonly resourceType: string;
}

export interface WindowSignInOptions {
  readonly auth: Pick<
    AuthClientShape,
    | "sessionId"
    | "otherAccount"
    | "sessionHandoverGranted"
    | "authorizationEndpoint"
    | "sessionHandover"
  >;
  readonly fetch: PartitionFetch;
  readonly partition: WindowPartition;
  // Where the mark lives (WINDOW_SESSION_FILE).
  readonly markPath: string;
  // Hears of each change of the window's hold; the window starts free.
  readonly hold: (state: Hold) => Effect.Effect<void>;
  // Hears of every hand-over's outcome, one tried again later included.
  readonly settled: (outcome: Outcome) => Effect.Effect<void>;
  // The try a minute after a 503 signed the window in, whose page met Auth's sign-in meanwhile.
  readonly handedLater: Effect.Effect<void>;
}

export interface WindowSignIn {
  // One hand-over, and after a 503 one more a minute later in the background, unless the window was
  // signed in meanwhile; never a third.
  // Never fails: the window's pages then sign in as before.
  readonly handOver: Effect.Effect<Outcome>;
  // Takes the sign-in of a session that ended out of the window. Does nothing to a window the app
  // never signed in, or whose session still runs. When the cookies stay, so does the hold, until a
  // later clearing works: this one again, or the one before the next hand-over.
  readonly takeOut: Effect.Effect<void>;
  // A request of the window to Lazurio Auth, before it goes: a page's visit of Auth's sign-in in a
  // window without its cookie waits for one hand-over. Returns within HANDOVER_WITHIN, and whether
  // the request has to start anew: Chromium read the cookies of a redirected request before, and
  // a page reaches Auth's sign-in by a redirect.
  readonly beforeRequest: (request: WindowRequest) => Effect.Effect<boolean>;
}

// Whether a request is the window's own visit of Lazurio Auth's authorization endpoint, where Auth
// shows its sign-in to a window without the session's cookie. Such a visit waits for one hand-over
// and then starts anew with its cookie, once per visit, so nothing repeats (the coordinator of Lazurio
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
  // How many hand-overs signed the window in, and the last one that did not: whose, and its end.
  let handed = 0;
  let failed: { readonly sessionId: string | undefined; readonly at: number } | undefined;
  let held: Hold = "free";
  const hold = (state: Hold) =>
    Effect.suspend(() => {
      if (held === state) return Effect.void;
      held = state;
      return options.hold(state);
    });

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

  // Every cookie goes (Auth's, the pages'): the session lives on for the browser, and an old cookie
  // would sign the window in again. When one stays, the whole storage goes; when that stays too, the
  // mark does for the next attempt. Whether the window holds nothing of an ended session. Callers
  // hold the lock.
  const clear = Effect.gen(function* () {
    const mark = yield* readMark;
    if (Option.isNone(mark)) return true;
    const current = yield* auth.sessionId;
    if (Option.isSome(current) && current.value === mark.value) return true;
    yield* hold("clearing");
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
    yield* Effect.logError("auth: the window's storage stayed, so the window opens no page");
    return false;
  });
  const takeOut = clear.pipe(Effect.tap((emptied) => hold(emptied ? "free" : "stayed")));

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

  // Callers hold the lock, here and in handOverOnce.
  const attempt = Effect.gen(function* () {
    const current = Option.getOrUndefined(yield* auth.sessionId);
    if (current === undefined) return "not-handed" as const;
    let mark = yield* readMark;
    // A sign-out that could not clear the window comes first; its cookies are another session's.
    if (Option.isSome(mark) && mark.value === SIGN_OUT_PENDING) {
      if (!(yield* takeOut)) return "not-handed" as const;
      mark = Option.none();
    }
    // A new sign-in without a sign-out: the window stays the person's, now with this session.
    // Another account's gets an empty window: its pages have cookies of their own, which would
    // keep them signed in as the account before.
    if (Option.isSome(mark) && mark.value !== current) {
      if (Option.isNone(yield* auth.otherAccount)) {
        yield* writeMark(current);
      } else {
        if (!(yield* takeOut)) return "not-handed" as const;
        mark = Option.none();
      }
    }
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
  const handOverOnce = attempt.pipe(
    Effect.tap((outcome: Outcome) =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        const sessionId = Option.getOrUndefined(yield* auth.sessionId);
        if (outcome === "handed") handed += 1;
        failed = outcome === "handed" ? undefined : { sessionId, at };
      }),
    ),
  );

  const handOver = Effect.gen(function* () {
    const first: Outcome = yield* lock.withPermits(1)(handOverOnce);
    yield* options.settled(first);
    if (first === "unavailable") {
      const before = handed;
      yield* Effect.gen(function* () {
        yield* Effect.sleep(AGAIN_AFTER_UNAVAILABLE);
        const second = yield* lock.withPermits(1)(
          Effect.suspend(() =>
            handed === before ? Effect.asSome(handOverOnce) : Effect.succeedNone,
          ),
        );
        if (Option.isNone(second)) return;
        yield* options.settled(second.value);
        if (second.value === "handed") yield* options.handedLater;
      }).pipe(Effect.forkIn(scope));
    }
    return first;
  }).pipe(Effect.withSpan("WindowSignIn.handOver"));

  // `before`: how many hand-overs had signed the window in when the visit came. One that ends while
  // the visit waits comes too late for its cookies.
  const visited = Effect.fn("WindowSignIn.visited")(function* (
    request: WindowRequest,
    before: number,
  ) {
    if (!(yield* auth.sessionHandoverGranted)) return false;
    const endpoint = yield* auth.authorizationEndpoint;
    if (Option.isNone(endpoint) || !isSignInVisit(request, endpoint.value)) return false;
    const signedIn = Effect.tryPromise({
      try: () => partition.signedIn(),
      catch: () => "not read" as const,
    }).pipe(Effect.orElseSucceed(() => false));
    const outcome = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const current = Option.getOrUndefined(yield* auth.sessionId);
        if (refusedFor !== undefined && refusedFor === current) return Option.none<Outcome>();
        if (yield* signedIn) return Option.none<Outcome>();
        // The hand-over just before this visit, as the start's before the first page, was the
        // visit's own: the page never waits for a second one.
        const now = yield* Clock.currentTimeMillis;
        if (
          failed !== undefined &&
          failed.sessionId === current &&
          now - failed.at < Duration.toMillis(HANDOVER_WITHIN)
        ) {
          return Option.none<Outcome>();
        }
        yield* Effect.logInfo(
          "auth: the window visits Lazurio Auth's sign-in, so it takes the app's",
        );
        return Option.some<Outcome>(yield* handOverOnce);
      }),
    );
    if (Option.isSome(outcome)) yield* options.settled(outcome.value);
    // Only with the cookie in the window, so the new request goes on and nothing repeats.
    return handed !== before && (yield* signedIn);
  });

  return {
    handOver,
    takeOut: lock
      .withPermits(1)(takeOut)
      .pipe(Effect.asVoid, Effect.withSpan("WindowSignIn.takeOut")),
    beforeRequest: (request) =>
      isPageLoad(request)
        ? Effect.suspend(() => visited(request, handed)).pipe(
            Effect.forkIn(scope, { startImmediately: true }),
            Effect.flatMap(Fiber.join),
            Effect.timeoutOption(HANDOVER_WITHIN),
            Effect.map(Option.getOrElse(() => false)),
          )
        : Effect.succeed(false),
  } satisfies WindowSignIn;
});
