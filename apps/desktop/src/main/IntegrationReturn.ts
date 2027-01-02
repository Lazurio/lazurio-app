// @effect-diagnostics-next-line nodeBuiltinImport:off - A scoped RFC 8252 loopback listener for the system browser.
import type * as NodeHttp from "node:http";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { listenForOAuthReturn } from "./AuthClient.ts";
import { SIGN_IN_PAGE_HEADERS } from "./SignInPage.ts";

const path = "/api/oauth/callback";
const lifetime = 10 * 60_000;
const parameter = Schema.String.check(
  Schema.isBetweenLength(1, 8192),
  Schema.isPattern(/^\P{Cc}+$/u),
  Schema.isPattern(/\S/u),
);
const fields = Schema.Struct({
  state: parameter,
  code: Schema.optional(parameter),
  error: Schema.optional(parameter),
  error_description: Schema.optional(parameter),
  domain: Schema.optional(parameter),
  site: Schema.optional(parameter),
});
const isParameter = Schema.is(parameter);
const isReturn = Schema.is(fields);
export type IntegrationAnswer = Redacted.Redacted<typeof fields.Type>;

class IntegrationReturnError extends Schema.TaggedError<IntegrationReturnError>()(
  "IntegrationReturnError",
  {
    reason: Schema.Literals(["unavailable", "expired", "invalid-state"]),
  },
) {}

export const withinIntegrationLifetime = Effect.timeoutOrElse({
  duration: lifetime,
  orElse: () => Effect.fail(new IntegrationReturnError({ reason: "expired" })),
});

// Check the literal registered path before any URL normalization. Executor only
// receives its own fields. Never include the request, state or code in an error.
const matchingReturn = (
  request: NodeHttp.IncomingMessage,
  authority: string,
  expected: Redacted.Redacted<string>,
): IntegrationAnswer | undefined => {
  const target = request.url ?? "";
  if (
    request.method !== "GET" ||
    request.headers.host !== authority ||
    request.headersDistinct.host?.length !== 1 ||
    !target.startsWith(path + "?") ||
    target.includes("#") ||
    target.length > 16384
  )
    return undefined;
  const query = target.slice(path.length + 1);
  // URLSearchParams would silently repair bad percent escapes and invalid UTF-8.
  try {
    decodeURIComponent(query);
  } catch {
    return undefined;
  }
  const parsed = new URLSearchParams(query);
  const seen = new Set<string>();
  for (const [key, value] of parsed) {
    if (seen.has(key) || key.length > 256 || value.length > 8192) return undefined;
    seen.add(key);
  }
  const answer = Object.fromEntries(
    [...parsed].filter(([key]) => Object.hasOwn(fields.fields, key)),
  );
  if (
    !isReturn(answer) ||
    answer.state !== Redacted.value(expected) ||
    (answer.code === undefined) === (answer.error === undefined) ||
    (answer.code !== undefined && answer.error_description !== undefined)
  )
    return undefined;
  return Redacted.make(answer);
};

// The caller owns the account and Environment binding, including cancellation
// on sign-out. Prepare must register this exact URI before returning the state
// and a lazy browser launch. No remote page can start or observe the listener.
export const receiveIntegrationReturn = Effect.fn("IntegrationReturn.receive")(
  function* <E, R>(
    prepare: (redirectUri: string) => Effect.Effect<
      {
        readonly state: Redacted.Redacted<string>;
        readonly open: Effect.Effect<unknown, E, R>;
      },
      E,
      R
    >,
    port = 0,
    // What the person's browser shows for the answer, a static page (SignInPage.ts); without it the
    // browser stays where it was.
    page?: string,
  ) {
    if (!Number.isInteger(port) || (port !== 0 && port < 1024) || port > 65535)
      return yield* new IntegrationReturnError({ reason: "unavailable" });
    const clock = yield* Clock.Clock;
    const expires = clock.currentTimeMillisUnsafe() + lifetime;
    const result = yield* Deferred.make<IntegrationAnswer>();
    let accept: ((request: NodeHttp.IncomingMessage) => IntegrationAnswer | undefined) | undefined;
    const handle: NodeHttp.RequestListener = (request, response) => {
      const answer = clock.currentTimeMillisUnsafe() < expires ? accept?.(request) : undefined;
      const headers = {
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        connection: "close",
      };
      if (answer === undefined) {
        response.writeHead(404, headers);
        response.end();
        return;
      }
      accept = undefined;
      if (page === undefined) response.writeHead(204, headers);
      else response.writeHead(200, { ...headers, ...SIGN_IN_PAGE_HEADERS });
      response.end(page);
      Deferred.doneUnsafe(result, Effect.succeed(answer));
    };
    // localhost can resolve to either family. Reserve both before asking the
    // provider to authorize, or give up without opening the browser.
    const unavailable = () => new IntegrationReturnError({ reason: "unavailable" });
    const reserved = yield* listenForOAuthReturn("127.0.0.1", port, handle).pipe(
      Effect.mapError(unavailable),
    );
    yield* listenForOAuthReturn("::1", reserved, handle).pipe(Effect.mapError(unavailable));
    const authority = "localhost:" + reserved;
    const attempt = yield* prepare("http://" + authority + path);
    if (!isParameter(Redacted.value(attempt.state)))
      return yield* new IntegrationReturnError({ reason: "invalid-state" });
    accept = (request) => matchingReturn(request, authority, attempt.state);
    yield* attempt.open;
    return yield* Deferred.await(result);
  },
  Effect.scoped,
  withinIntegrationLifetime,
);
