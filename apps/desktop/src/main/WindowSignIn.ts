import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import type { AuthClientShape } from "./AuthClient.ts";

// The window's sign-in, handed over from the app's (Matěj, 5. 12. 2026: the window takes the
// sign-in from the browser with one request). One POST in the window's partition: Lazurio Auth
// answers with the cookie of the same session, so the Overview and the Environments in the window
// sign in by themselves. Without a cookie that outlives a restart, it runs at each start.

// How long a start waits for the answer before the window opens anyway; the page then signs in as
// before.
export const HANDOVER_WITHIN = Duration.seconds(5);

// The window partition's fetch (Electron's session.fetch): its cookies go and come with the request.
export type PartitionFetch = (url: string, init: RequestInit) => Promise<Response>;

// What one hand-over came to: the window signed in (204); Auth refused the app's token (401), so the
// person signs in again; Auth could not sign the cookie (503), worth one more try; or nothing to
// do, as without the scope, without an answer, or before the issuer routes the hand-over (404).
export type Outcome = "handed" | "refused" | "unavailable" | "not-handed";

const outcome = (value: Outcome): Outcome => value;

// The one more try after a 503 (Auth's contract: try again later).
export const AGAIN_AFTER_UNAVAILABLE = Duration.minutes(1);

// One hand-over. Nothing is sent without the scope, and no failure stops the app: the window's
// pages then sign in as before.
export const handOver = Effect.fn("WindowSignIn.handOver")(function* (
  auth: Pick<AuthClientShape, "sessionHandover">,
  fetch: PartitionFetch,
) {
  const handover = yield* auth.sessionHandover.pipe(
    Effect.orElseSucceed(() => Option.none<never>()),
  );
  if (Option.isNone(handover)) {
    yield* Effect.logInfo("auth: no sign-in to hand over to the window");
    return outcome("not-handed");
  }
  const { url, token } = handover.value;
  // No body, no query, no Origin: the main process sends none (Lazurio Auth refuses a page's).
  const status = yield* Effect.tryPromise({
    try: () =>
      fetch(url, {
        method: "POST",
        credentials: "include",
        headers: { authorization: `Bearer ${Redacted.value(token)}` },
      }).then((response) => response.status),
    // Lazurio Auth out of reach: the same as no answer.
    catch: () => "unreachable" as const,
  }).pipe(Effect.timeoutOption(HANDOVER_WITHIN), Effect.option, Effect.map(Option.flatten));
  if (Option.isNone(status)) {
    yield* Effect.logWarning("auth: the window's sign-in was not handed over: no answer");
    return outcome("not-handed");
  }
  if (status.value !== 204) {
    yield* Effect.logWarning("auth: the window's sign-in was not handed over", {
      status: status.value,
    });
    return status.value === 401
      ? outcome("refused")
      : status.value === 503
        ? outcome("unavailable")
        : outcome("not-handed");
  }
  yield* Effect.logInfo("auth: the window's sign-in handed over");
  return outcome("handed");
});

// A hand-over whose outcome `settle` takes, and after a 503 one more a minute later, in the
// background of the scope; never a third.
export const handOverAndSettle = Effect.fn("WindowSignIn.handOverAndSettle")(function* (
  auth: Pick<AuthClientShape, "sessionHandover">,
  fetch: PartitionFetch,
  settle: (outcome: Outcome) => Effect.Effect<void>,
) {
  const first = yield* handOver(auth, fetch);
  yield* settle(first);
  if (first === "unavailable") {
    yield* Effect.sleep(AGAIN_AFTER_UNAVAILABLE).pipe(
      Effect.andThen(handOver(auth, fetch)),
      Effect.flatMap(settle),
      Effect.forkScoped,
    );
  }
  return first;
});

// Whether a request is the window's own visit of Lazurio Auth's authorization endpoint, where Auth
// shows its sign-in to a window without the session's cookie. Such a visit waits for one hand-over
// and then goes on with its cookie, once per visit, so nothing repeats (the coordinator of Lazurio
// App, 5. 12.); the page is never refused (ADR 0009).
export const isSignInVisit = (
  request: { readonly url: string; readonly method: string; readonly resourceType: string },
  authorizationEndpoint: string,
): boolean => {
  if (request.method !== "GET" || request.resourceType !== "mainFrame") return false;
  const url = URL.parse(request.url);
  const endpoint = URL.parse(authorizationEndpoint);
  return (
    url !== null &&
    endpoint !== null &&
    url.origin === endpoint.origin &&
    url.pathname === endpoint.pathname
  );
};

// The window's partition at a sign-out: its cookies removed and counted, or its whole storage
// removed.
export interface WindowPartition {
  readonly clearCookies: () => Promise<void>;
  readonly cookiesLeft: () => Promise<number>;
  readonly clearAll: () => Promise<void>;
}

// In userData: a sign-out that could not clear the window, which the next start clears first.
export const SIGN_OUT_PENDING_FILE = "window-sign-out-pending";

// How many cookies the window has left after the step, none when it failed.
const leftAfter = (step: () => Promise<void>, partition: WindowPartition) =>
  Effect.tryPromise({
    try: () => step().then(() => partition.cookiesLeft()),
    catch: () => "failed" as const,
  }).pipe(Effect.option);

// A sign-out of the app takes every cookie out of the window (Auth's, the Overview's, the
// Environments' gateways', the modules'): the session lives on for the browser, and an old cookie
// would sign the window in again (the coordinator of Lazurio App, 5. 12.). When one stays, the whole
// storage goes; when that fails too, the next start clears it first.
export const takeOut = Effect.fn("WindowSignIn.takeOut")(function* (
  partition: WindowPartition,
  pendingPath: string,
) {
  const cookies = yield* leftAfter(partition.clearCookies, partition);
  if (Option.getOrUndefined(cookies) === 0) {
    yield* Effect.logInfo("auth: the window's sign-in taken out");
    return "cookies" as const;
  }
  yield* Effect.logWarning("auth: the window's sign-in stayed, so its whole storage goes", {
    left: Option.getOrElse(cookies, () => "unknown"),
  });
  const all = yield* leftAfter(partition.clearAll, partition);
  if (Option.getOrUndefined(all) === 0) {
    yield* Effect.logInfo("auth: the window's sign-in taken out with its whole storage");
    return "storage" as const;
  }
  yield* Effect.logError("auth: the window's storage stayed; the next start clears it first");
  yield* (yield* FileSystem.FileSystem).writeFileString(pendingPath, "").pipe(Effect.ignore);
  return "next-start" as const;
});

// At a start, before the window loads anything: the storage of a sign-out that could not clear it.
export const clearPending = Effect.fn("WindowSignIn.clearPending")(function* (
  partition: WindowPartition,
  pendingPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  if (!(yield* fileSystem.exists(pendingPath).pipe(Effect.orElseSucceed(() => false)))) return;
  const all = yield* leftAfter(partition.clearAll, partition);
  if (Option.getOrUndefined(all) !== 0) {
    yield* Effect.logError("auth: the window's storage stayed at the start too; tried again next");
    return;
  }
  yield* fileSystem.remove(pendingPath, { force: true }).pipe(Effect.ignore);
  yield* Effect.logInfo("auth: the window's storage cleared at the start, after a sign-out");
});
