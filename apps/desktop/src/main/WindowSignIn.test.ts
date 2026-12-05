import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import { AuthUnreachableError, type SessionHandover } from "./AuthClient.ts";
import {
  HANDOVER_WITHIN,
  handOver,
  type PartitionCookies,
  type PartitionFetch,
  takeOut,
} from "./WindowSignIn.ts";

const handover: SessionHandover = {
  url: "https://auth.lazurio.ai/realms/workspace/lazurio-session-handover/session",
  token: Redacted.make("token-of-the-scope"),
};

const authWith = (answer: Effect.Effect<Option.Option<SessionHandover>, AuthUnreachableError>) => ({
  sessionHandover: answer,
});

// A partition's fetch that records each request and answers with `status`.
const recording = (status: number) => {
  const requests: Array<{ readonly url: string; readonly init: RequestInit }> = [];
  const fetch: PartitionFetch = (url, init) => {
    requests.push({ url, init });
    return Promise.resolve(new Response(null, { status }));
  };
  return { requests, fetch };
};

describe("WindowSignIn.handOver", () => {
  it.effect("sends one POST with the bearer only, and is handed over on 204", () =>
    Effect.gen(function* () {
      const partition = recording(204);
      assert.isTrue(yield* handOver(authWith(Effect.succeedSome(handover)), partition.fetch));
      assert.lengthOf(partition.requests, 1);
      const [request] = partition.requests;
      assert.strictEqual(request?.url, handover.url);
      assert.strictEqual(request?.init.method, "POST");
      assert.strictEqual(request?.init.credentials, "include");
      assert.isUndefined(request?.init.body);
      assert.deepStrictEqual(request?.init.headers, { authorization: "Bearer token-of-the-scope" });
    }),
  );

  it.effect("is not handed over on a refusal, Auth out of reach, or no answer", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* handOver(authWith(Effect.succeedSome(handover)), recording(401).fetch));
      assert.isFalse(
        yield* handOver(authWith(Effect.succeedSome(handover)), () =>
          Promise.reject(new Error("offline")),
        ),
      );
      const waiting = yield* handOver(
        authWith(Effect.succeedSome(handover)),
        () => new Promise<Response>(() => {}),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust(HANDOVER_WITHIN);
      assert.isFalse(yield* Fiber.join(waiting));
    }),
  );

  it.effect("sends nothing without the scope or the session, and never fails the app", () =>
    Effect.gen(function* () {
      const partition = recording(204);
      assert.isFalse(yield* handOver(authWith(Effect.succeedNone), partition.fetch));
      assert.isFalse(
        yield* handOver(
          authWith(Effect.fail(new AuthUnreachableError({ operation: "refresh" }))),
          partition.fetch,
        ),
      );
      assert.lengthOf(partition.requests, 0);
    }),
  );
});

describe("WindowSignIn.takeOut", () => {
  const cookies = (clear: () => Promise<void>, left: number): PartitionCookies => ({
    clear,
    remaining: () => Promise.resolve(left),
  });

  it.effect("is taken out once no cookie of Lazurio Auth remains", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* takeOut(cookies(() => Promise.resolve(), 0)));
    }),
  );

  it.effect(
    "tells a cookie that remained, or a clearing that failed, and never fails the app",
    () =>
      Effect.gen(function* () {
        assert.isFalse(yield* takeOut(cookies(() => Promise.resolve(), 1)));
        assert.isFalse(yield* takeOut(cookies(() => Promise.reject(new Error("disk")), 0)));
      }),
  );
});
