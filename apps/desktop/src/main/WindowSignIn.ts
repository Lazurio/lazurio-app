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

// One hand-over; whether Lazurio Auth signed the window in (204). Nothing is sent without the scope,
// and no failure stops the app: the window's pages then sign in as before.
export const handOver = Effect.fn("WindowSignIn.handOver")(function* (
  auth: Pick<AuthClientShape, "sessionHandover">,
  fetch: PartitionFetch,
) {
  const handover = yield* auth.sessionHandover.pipe(
    Effect.orElseSucceed(() => Option.none<never>()),
  );
  if (Option.isNone(handover)) {
    yield* Effect.logInfo("auth: no sign-in to hand over to the window");
    return false;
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
    return false;
  }
  if (status.value !== 204) {
    yield* Effect.logWarning("auth: the window's sign-in was not handed over", {
      status: status.value,
    });
    return false;
  }
  yield* Effect.logInfo("auth: the window's sign-in handed over");
  return true;
});

// The window's partition at a sign-out: Lazurio Auth's cookies removed and counted, or its whole
// storage removed.
export interface WindowPartition {
  readonly clearAuthCookies: () => Promise<void>;
  readonly authCookiesLeft: () => Promise<number>;
  readonly clearAll: () => Promise<void>;
}

// In userData: a sign-out that could not clear the window, which the next start clears first.
export const SIGN_OUT_PENDING_FILE = "window-sign-out-pending";

// How many of Lazurio Auth's cookies are left after the step, none when it failed.
const leftAfter = (step: () => Promise<void>, partition: WindowPartition) =>
  Effect.tryPromise({
    try: () => step().then(() => partition.authCookiesLeft()),
    catch: () => "failed" as const,
  }).pipe(Effect.option);

// A sign-out of the app takes Lazurio Auth's cookies out of the window, so the window signs in again
// only with a new sign-in: the session lives on for the browser, and an old cookie would sign the
// window in with prompt=none (the coordinator of Lazurio App, 5. 12.). When the cookies stay, the
// partition's whole storage goes; when that fails too, the next start clears it first.
export const takeOut = Effect.fn("WindowSignIn.takeOut")(function* (
  partition: WindowPartition,
  pendingPath: string,
) {
  const cookies = yield* leftAfter(partition.clearAuthCookies, partition);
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
