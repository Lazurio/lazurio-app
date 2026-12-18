import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import { receiveIntegrationReturn } from "./IntegrationReturn.ts";

const state = Redacted.make("test-state");
const accepted = "?state=test-state&code=sample%2Bvalue&scope=ignored";
const browser = async (address: string, method: string) => {
  try {
    // @effect-diagnostics-next-line globalFetch:off - A synthetic browser outside the app.
    const reply = await fetch(address, { method, redirect: "manual" });
    return {
      status: reply.status,
      cache: reply.headers.get("cache-control"),
      text: await reply.text(),
    };
  } catch {
    return undefined;
  }
};
const visit = (address: string, method = "GET") => Effect.promise(() => browser(address, method));

describe("Integration sign-in return", () => {
  it.effect(
    "reserves the registered path and accepts one matching return without reflecting it",
    () =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<string>();
        const attempt = yield* Effect.forkChild(
          receiveIntegrationReturn((uri) =>
            Effect.succeed({ state, open: Deferred.succeed(ready, uri) }),
          ),
        );
        const uri = yield* Deferred.await(ready);
        assert.match(uri, /^http:\/\/localhost:\d+\/api\/oauth\/callback$/u);
        const refused = [
          uri + "?state=test-state",
          uri + "?code=sample",
          uri + "?state=wrong&code=sample",
          uri + "?state=test-state&code=",
          uri + "?state=test-state&code=sample&error=no",
          uri + accepted + "&state=test-state",
          uri + accepted + "&%63ode=another",
          uri + "?state=test-state&code=%ZZ",
          uri + "?state=test-state&code=+",
          uri + "?state=test-state&code=%0A",
          uri + "?state=test-state&code=a&error_description=conflict",
          uri + "?state=test-state&code=" + "a".repeat(8193),
          uri.replace("localhost", "127.0.0.1") + accepted,
          uri.replace("/api/oauth/", "/api/integrations/oauth/") + accepted,
        ];
        for (const address of refused) assert.strictEqual((yield* visit(address))?.status, 404);
        assert.strictEqual((yield* visit(uri + accepted, "POST"))?.status, 404);
        const response = yield* visit(uri + accepted);
        assert.deepStrictEqual(response, { status: 204, cache: "no-store", text: "" });
        const result = yield* Fiber.join(attempt);
        assert.isFalse(JSON.stringify(result).includes("sample"));
        const lines: string[] = [];
        const capture = Logger.map(Logger.formatJson, (line) => {
          lines.push(line);
        });
        yield* Effect.log(result).pipe(Effect.provide(Logger.layer([capture])));
        assert.lengthOf(lines, 1);
        assert.notInclude(lines.join(""), "sample");
        assert.notInclude(lines.join(""), "test-state");
        assert.deepStrictEqual(Redacted.value(result), {
          state: "test-state",
          code: "sample+value",
        });
        assert.isUndefined(yield* visit(uri + accepted));
      }),
  );
  it.effect("does not accept an early request or a replay while opening the browser", () =>
    Effect.gen(function* () {
      const result = yield* receiveIntegrationReturn((uri) =>
        Effect.gen(function* () {
          assert.strictEqual((yield* visit(uri + accepted))?.status, 404);
          return {
            state,
            open: Effect.gen(function* () {
              const reply = yield* visit(uri + "?state=test-state&error=access_denied");
              assert.strictEqual(reply?.status, 204);
              assert.strictEqual((yield* visit(uri + accepted))?.status, 404);
            }),
          };
        }),
      );
      assert.deepStrictEqual(Redacted.value(result), {
        state: "test-state",
        error: "access_denied",
      });
    }),
  );
  it.effect("does not start a second sign-in on an occupied port and closes on cancellation", () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<string>();
      const first = yield* Effect.forkChild(
        receiveIntegrationReturn((uri) =>
          Effect.succeed({ state, open: Deferred.succeed(ready, uri) }),
        ),
      );
      const uri = yield* Deferred.await(ready);
      const failure = yield* Effect.flip(
        receiveIntegrationReturn(() => Effect.fail("started"), Number(new URL(uri).port)),
      );
      assert.notStrictEqual(failure, "started");
      yield* Fiber.interrupt(first);
      assert.isUndefined(yield* visit(uri + accepted));
    }),
  );
  it.effect("keeps overlapping attempts separate and expires a waiting browser", () =>
    Effect.gen(function* () {
      const first = yield* Deferred.make<string>();
      const second = yield* Deferred.make<string>();
      const waiting = yield* Effect.forkChild(
        Effect.flip(
          receiveIntegrationReturn((uri) =>
            Effect.succeed({
              state: Redacted.make("other-state"),
              open: Deferred.succeed(first, uri),
            }),
          ),
        ),
      );
      const active = yield* Effect.forkChild(
        receiveIntegrationReturn((uri) =>
          Effect.succeed({ state, open: Deferred.succeed(second, uri) }),
        ),
      );
      const a = yield* Deferred.await(first);
      const b = yield* Deferred.await(second);
      assert.notStrictEqual(a, b);
      assert.strictEqual((yield* visit(a + accepted))?.status, 404);
      assert.strictEqual((yield* visit(b + accepted))?.status, 204);
      yield* Fiber.join(active);
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual((yield* Fiber.join(waiting)).reason, "expired");
      assert.isUndefined(yield* visit(a + accepted));
    }),
  );
  it.effect("closes after a launch failure and never opens with an empty state", () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<string>();
      const outcome = yield* Effect.flip(
        receiveIntegrationReturn((uri) =>
          Effect.succeed({
            state,
            open: Deferred.succeed(ready, uri).pipe(Effect.andThen(Effect.fail("cancelled"))),
          }),
        ),
      );
      assert.strictEqual(outcome, "cancelled");
      assert.isUndefined(yield* visit((yield* Deferred.await(ready)) + accepted));
      const failure = yield* Effect.flip(
        receiveIntegrationReturn(() =>
          Effect.succeed({
            state: Redacted.make(""),
            open: Effect.die("unexpected browser launch"),
          }),
        ),
      );
      assert.strictEqual(failure.reason, "invalid-state");
    }),
  );
  it.effect("includes preparation in the deadline and closes on timeout", () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<string>();
      const attempt = yield* Effect.forkChild(
        Effect.flip(
          receiveIntegrationReturn((uri) =>
            Deferred.succeed(ready, uri).pipe(Effect.andThen(Effect.never)),
          ),
        ),
      );
      const uri = yield* Deferred.await(ready);
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual((yield* Fiber.join(attempt)).reason, "expired");
      assert.isUndefined(yield* visit(uri + accepted));
    }),
  );
});
