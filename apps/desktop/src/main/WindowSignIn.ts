import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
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

// The window partition's cookies of Lazurio Auth: removed, and counted after.
export interface PartitionCookies {
  readonly clear: () => Promise<void>;
  readonly remaining: () => Promise<number>;
}

// A sign-out of the app takes Lazurio Auth's cookies out of the window, so the window signs in
// again only with a new sign-in (the coordinator of Lazurio App, 5. 12.: the browser stays signed
// in). Whether none remains; a failure is logged as an error and never stops the app.
export const takeOut = Effect.fn("WindowSignIn.takeOut")(function* (cookies: PartitionCookies) {
  const remaining = yield* Effect.tryPromise({
    try: () => cookies.clear().then(() => cookies.remaining()),
    catch: () => "failed" as const,
  }).pipe(Effect.orElseSucceed(() => "failed" as const));
  if (remaining !== 0) {
    yield* Effect.logError("auth: the window's sign-in was not taken out", { remaining });
    return false;
  }
  yield* Effect.logInfo("auth: the window's sign-in taken out");
  return true;
});
