import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type { Locale } from "../ui/messages.ts";
import type { AuthClientShape, SignInError } from "./AuthClient.ts";
import { signInFromDocument } from "./IntegrationDocument.ts";
import type { IntegrationAnswer } from "./IntegrationReturn.ts";
import { destinationOf, environmentOriginOf } from "./Navigation.ts";
import { signInPage } from "./SignInPage.ts";
import type { PartitionFetch } from "./WindowSignIn.ts";

// Signs a person in to an Integration in their computer's own browser, which reaches no Environment
// without a system VPN, so the service returns to a port of this app (ADR 0001 point 4). The page
// only navigates to the hand-over's address: it never gets the service's address or the answer.

// The Launchpad's `appReturnPath` (`src/launchpad/app-return.ts` in LazurioPlatform).
const HAND_OVER_PATH = "/api/integrations/app-return";
// How long after the person's last click or key in the page a hand-over still counts as theirs: the
// Environment first asks the service whether it takes a return to this computer (15 s at most) and
// may save a server before that.
export const HAND_OVER_AFTER_INPUT_MS = 60_000;
// The Environment registers the app at the service before it answers.
const START_WITHIN = "90 seconds";
const CANCEL_WITHIN = "10 seconds";

export interface HandOver {
  readonly origin: string;
  readonly session: string;
}

// The hand-over an address asks for: exactly the path with one session, on an Environment's Lazurio.
export const handOverOf = (address: string): HandOver | undefined => {
  const origin = environmentOriginOf(address);
  const url = URL.parse(address);
  if (origin === undefined || url === null || url.pathname !== HAND_OVER_PATH) return undefined;
  const session = /^\?session=([0-9a-f]{32})$/u.exec(url.search)?.[1];
  return session === undefined || url.hash !== "" ? undefined : { origin, session };
};

const encodeBody = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const Started = Schema.Struct({ url: Schema.String, state: Schema.NonEmptyString });
const Finished = Schema.Struct({ kind: Schema.Literals(["connected", "pending", "ended"]) });

class IntegrationSignInError extends Schema.TaggedError<IntegrationSignInError>()(
  "IntegrationSignInError",
  {
    // Never an address, a state or a code.
    step: Schema.Literals(["account", "start", "address", "browser", "finish"]),
  },
) {}

export type Document = Omit<
  Parameters<typeof signInFromDocument>[0],
  "origin" | "auth" | "sessionId"
>;

export interface IntegrationSignInOptions {
  readonly auth: Pick<AuthClientShape, "sessionId" | "changes" | "accountSubject">;
  // The window partition's fetch: the Environment sees the session of the page itself.
  readonly fetch: PartitionFetch;
  // Opens the service's sign-in in the system's browser.
  readonly openBrowser: (address: string) => Effect.Effect<void, SignInError>;
  readonly locale: Locale;
}

export const make = (options: IntegrationSignInOptions) => {
  // Same-origin, as the page's own request: the Environment admits a change only so.
  const post = <A>(
    { origin }: HandOver,
    path: string,
    body: Redacted.Redacted<unknown>,
    schema: Schema.Codec<A, unknown>,
    step: IntegrationSignInError["step"],
  ) =>
    Effect.tryPromise({
      try: async (signal) => {
        const response = await options.fetch(`${origin}${path}`, {
          method: "POST",
          credentials: "include",
          redirect: "error",
          cache: "no-store",
          headers: {
            "content-type": "application/json",
            origin,
            "sec-fetch-site": "same-origin",
          },
          body: encodeBody(Redacted.value(body)),
          signal,
        });
        if (!response.ok) throw new Error("refused");
        return (await response.json()) as unknown;
      },
      catch: () => new IntegrationSignInError({ step }),
    }).pipe(
      Effect.flatMap((value) =>
        Schema.decodeUnknownEffect(schema)(value).pipe(
          Effect.mapError(() => new IntegrationSignInError({ step })),
        ),
      ),
    );

  const attempt = Effect.fn("IntegrationSignIn.attempt")(function* (
    handOver: HandOver,
    document: Document,
  ) {
    const { auth } = options;
    const sessionId = yield* auth.sessionId;
    const subject = yield* auth.accountSubject;
    if (Option.isNone(sessionId) || Option.isNone(subject)) {
      return yield* new IntegrationSignInError({ step: "account" });
    }
    const { session, origin } = handOver;
    return yield* signInFromDocument(
      { ...document, origin, auth, sessionId: sessionId.value },
      (_origin, redirectUri) =>
        Effect.gen(function* () {
          const started = yield* post(
            handOver,
            `${HAND_OVER_PATH}/start`,
            Redacted.make({
              session,
              port: Number(new URL(redirectUri).port),
              subject: subject.value,
            }),
            Started,
            "start",
          ).pipe(
            Effect.timeoutOrElse({
              duration: START_WITHIN,
              orElse: () => Effect.fail(new IntegrationSignInError({ step: "start" })),
            }),
          );
          const url = URL.parse(started.url);
          // Only a service outside Lazurio, returning to the very port this attempt holds.
          if (
            url === null ||
            url.protocol !== "https:" ||
            destinationOf(started.url)._tag !== "SystemBrowser" ||
            url.searchParams.getAll("redirect_uri").join() !== redirectUri ||
            url.searchParams.getAll("state").join() !== started.state
          ) {
            return yield* new IntegrationSignInError({ step: "address" });
          }
          return {
            state: Redacted.make(started.state),
            open: options
              .openBrowser(started.url)
              .pipe(Effect.mapError(() => new IntegrationSignInError({ step: "browser" }))),
            deliver: (answer: IntegrationAnswer) =>
              post(
                handOver,
                `${HAND_OVER_PATH}/finish`,
                Redacted.make({ session, answer: Redacted.value(answer) }),
                Finished,
                "finish",
              ).pipe(Effect.map(({ kind }) => kind)),
          };
        }),
      0,
      signInPage(options.locale, "returned"),
    );
  });

  // Takes a hand-over from start to end. Never fails: an attempt that stops ends the sign-in at the
  // Environment too, so the page stops waiting; one already delivered there keeps its own outcome.
  return (handOver: HandOver, document: Document) =>
    attempt(handOver, document).pipe(
      Effect.tap((kind) => Effect.logInfo("integration sign-in returned", { kind })),
      Effect.tapError((error) =>
        Effect.logWarning("integration sign-in stopped", {
          reason: error._tag,
          ...("step" in error ? { step: error.step } : {}),
          ...("reason" in error ? { why: error.reason } : {}),
        }),
      ),
      Effect.onError(() =>
        post(
          handOver,
          "/api/integrations/cancel",
          Redacted.make({ session: handOver.session }),
          Schema.Unknown,
          "finish",
        ).pipe(Effect.timeoutOption(CANCEL_WITHIN), Effect.ignore),
      ),
      Effect.ignore,
      Effect.withSpan("IntegrationSignIn"),
    );
};
