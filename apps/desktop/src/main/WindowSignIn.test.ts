import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import { AuthUnreachableError, type SessionHandover } from "./AuthClient.ts";
import {
  clearPending,
  HANDOVER_WITHIN,
  handOver,
  type PartitionFetch,
  SIGN_OUT_PENDING_FILE,
  takeOut,
  type WindowPartition,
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

// A window's partition whose steps answer as given: how many of Auth's cookies each leaves, or a
// failure; and which steps ran.
const partitionWith = (afterCookies: number | "fails", afterAll: number | "fails") => {
  const steps: Array<string> = [];
  let left = 2;
  const run = (step: string, then: number | "fails") => () => {
    steps.push(step);
    if (then === "fails") return Promise.reject(new Error("disk"));
    left = then;
    return Promise.resolve();
  };
  const partition: WindowPartition = {
    clearAuthCookies: run("cookies", afterCookies),
    authCookiesLeft: () => Promise.resolve(left),
    clearAll: run("all", afterAll),
  };
  return { steps, partition };
};

const inTemp = <A, E>(
  body: (pendingPath: string) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    return yield* body(path.join(directory, SIGN_OUT_PENDING_FILE));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("WindowSignIn.takeOut", () => {
  it.effect("takes Auth's cookies out, and nothing more when none remains", () =>
    inTemp((pendingPath) =>
      Effect.gen(function* () {
        const window = partitionWith(0, 0);
        assert.strictEqual(yield* takeOut(window.partition, pendingPath), "cookies");
        assert.deepStrictEqual(window.steps, ["cookies"]);
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(pendingPath));
      }),
    ),
  );

  it.effect("clears the whole storage when a cookie stays or the clearing fails", () =>
    inTemp((pendingPath) =>
      Effect.gen(function* () {
        const stayed = partitionWith(1, 0);
        assert.strictEqual(yield* takeOut(stayed.partition, pendingPath), "storage");
        assert.deepStrictEqual(stayed.steps, ["cookies", "all"]);
        const failed = partitionWith("fails", 0);
        assert.strictEqual(yield* takeOut(failed.partition, pendingPath), "storage");
        assert.isFalse(yield* (yield* FileSystem.FileSystem).exists(pendingPath));
      }),
    ),
  );

  it.effect("leaves the clearing to the next start, before the window loads, when both fail", () =>
    inTemp((pendingPath) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        assert.strictEqual(
          yield* takeOut(partitionWith("fails", "fails").partition, pendingPath),
          "next-start",
        );
        assert.isTrue(yield* fileSystem.exists(pendingPath));
        // A start whose clearing fails again keeps the note for the start after it.
        const again = partitionWith(0, "fails");
        yield* clearPending(again.partition, pendingPath);
        assert.deepStrictEqual(again.steps, ["all"]);
        assert.isTrue(yield* fileSystem.exists(pendingPath));
        const next = partitionWith(0, 0);
        yield* clearPending(next.partition, pendingPath);
        assert.deepStrictEqual(next.steps, ["all"]);
        assert.isFalse(yield* fileSystem.exists(pendingPath));
      }),
    ),
  );

  it.effect("clears nothing at a start without a failed sign-out", () =>
    inTemp((pendingPath) =>
      Effect.gen(function* () {
        const window = partitionWith(0, 0);
        yield* clearPending(window.partition, pendingPath);
        assert.deepStrictEqual(window.steps, []);
      }),
    ),
  );
});
