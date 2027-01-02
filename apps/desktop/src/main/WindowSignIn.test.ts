import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { AuthUnreachableError, type SessionHandover } from "./AuthClient.ts";
import {
  AGAIN_AFTER_UNAVAILABLE,
  HANDOVER_WITHIN,
  type Hold,
  isSignInVisit,
  make,
  type Outcome,
  type PartitionFetch,
  WINDOW_SESSION_FILE,
  type WindowRequest,
  type WindowSignIn,
} from "./WindowSignIn.ts";

const ENDPOINT = "https://auth.example.test/realms/workspace/protocol/auth";
const HANDOVER: SessionHandover = {
  url: "https://auth.lazurio.ai/realms/workspace/lazurio-session-handover/session",
  token: Redacted.make("token-of-the-scope"),
};
const VISIT: WindowRequest = {
  url: `${ENDPOINT}?client_id=dashboard`,
  method: "GET",
  resourceType: "mainFrame",
};

interface Harness {
  readonly window: WindowSignIn;
  // The app's session at Lazurio Auth, and whether its sign-in was granted the hand-over.
  readonly app: {
    sessionId: string | undefined;
    // The session is of another account than the one before (AuthClient.otherAccount).
    otherAccount: boolean;
    granted: boolean;
    handover: Effect.Effect<Option.Option<SessionHandover>, AuthUnreachableError>;
  };
  readonly requests: Array<{ readonly url: string; readonly init: RequestInit }>;
  // How the partition's fetch answers.
  readonly server: { answer: PartitionFetch };
  // The window's cookies, whether one is Auth's, what each clearing leaves, and which ran.
  readonly partition: {
    cookies: number;
    signedIn: boolean;
    afterCookies: number | "fails";
    afterAll: number | "fails";
    readonly steps: Array<string>;
  };
  readonly settled: Array<Outcome>;
  // Each change of the window's hold.
  readonly holds: Array<Hold>;
  // How often a later try, not the start's or a visit's, signed the window in.
  readonly later: { times: number };
  // Resolves once so many outcomes were heard.
  readonly settledTimes: (times: number) => Effect.Effect<void>;
  readonly marked: Effect.Effect<boolean>;
}

const answering =
  (status: number): PartitionFetch =>
  () =>
    Promise.resolve(new Response(null, { status }));

const withWindow = <A, E>(
  body: (harness: Harness) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const markPath = path.join(yield* fileSystem.makeTempDirectoryScoped(), WINDOW_SESSION_FILE);
    const app: Harness["app"] = {
      sessionId: "session-1",
      otherAccount: false,
      granted: true,
      handover: Effect.succeedSome(HANDOVER),
    };
    const partition: Harness["partition"] = {
      cookies: 2,
      signedIn: false,
      afterCookies: 0,
      afterAll: 0,
      steps: [],
    };
    const clear = (step: string, left: number | "fails") => {
      partition.steps.push(step);
      if (left === "fails") return Promise.reject(new Error("disk"));
      partition.cookies = left;
      return Promise.resolve();
    };
    const requests: Harness["requests"] = [];
    const server: Harness["server"] = { answer: answering(204) };
    const settled: Array<Outcome> = [];
    const holds: Array<Hold> = [];
    const later: Harness["later"] = { times: 0 };
    const waiting: Array<() => void> = [];
    const settledTimes = (times: number) =>
      Effect.callback<void>((resume) => {
        const check = () => {
          if (settled.length >= times) resume(Effect.void);
        };
        waiting.push(check);
        check();
      });
    const window = yield* make({
      auth: {
        sessionId: Effect.sync(() => Option.fromUndefinedOr(app.sessionId)),
        otherAccount: Effect.sync(() => (app.otherAccount ? Option.some("") : Option.none())),
        sessionHandoverGranted: Effect.sync(() => app.sessionId !== undefined && app.granted),
        authorizationEndpoint: Effect.succeedSome(ENDPOINT),
        sessionHandover: Effect.suspend(() => app.handover),
      },
      fetch: (url, init) => {
        requests.push({ url, init });
        return server.answer(url, init);
      },
      partition: {
        signedIn: () => Promise.resolve(partition.signedIn),
        clearCookies: () => clear("cookies", partition.afterCookies),
        cookiesLeft: () => Promise.resolve(partition.cookies),
        clearAll: () => clear("all", partition.afterAll),
      },
      markPath,
      hold: (state) => Effect.sync(() => void holds.push(state)),
      settled: (outcome) =>
        Effect.sync(() => {
          settled.push(outcome);
          for (const check of waiting) check();
        }),
      handedLater: Effect.sync(() => {
        later.times += 1;
      }),
    });
    const marked = fileSystem.exists(markPath).pipe(Effect.orDie);
    return yield* body({
      window,
      app,
      requests,
      server,
      partition,
      settled,
      holds,
      later,
      settledTimes,
      marked,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("WindowSignIn.handOver", () => {
  it.effect("sends one POST with the bearer only, and is handed over on 204", () =>
    withWindow(({ window, requests, settled }) =>
      Effect.gen(function* () {
        assert.strictEqual(yield* window.handOver, "handed");
        assert.lengthOf(requests, 1);
        const [request] = requests;
        assert.strictEqual(request?.url, HANDOVER.url);
        assert.strictEqual(request?.init.method, "POST");
        assert.strictEqual(request?.init.credentials, "include");
        assert.isUndefined(request?.init.body);
        assert.deepStrictEqual(request?.init.headers, {
          authorization: "Bearer token-of-the-scope",
        });
        assert.deepStrictEqual(settled, ["handed"]);
      }),
    ),
  );

  it.effect("tells a refusal, an unavailable Auth, and nothing to do apart", () =>
    withWindow(({ window, server }) =>
      Effect.gen(function* () {
        for (const [status, outcome] of [
          [401, "refused"],
          [503, "unavailable"],
          // Before the issuer's edge routes the hand-over, and a request Auth does not take.
          [404, "not-handed"],
          [400, "not-handed"],
        ] as const) {
          server.answer = answering(status);
          assert.strictEqual(yield* window.handOver, outcome);
        }
        server.answer = () => Promise.reject(new Error("offline"));
        assert.strictEqual(yield* window.handOver, "not-handed");
      }),
    ),
  );

  it.effect("gives up after its limit and cuts the request off, so no late answer signs in", () =>
    withWindow(({ window, server }) =>
      Effect.gen(function* () {
        const sent = yield* Deferred.make<AbortSignal | null | undefined>();
        server.answer = (_url, init) => {
          Deferred.doneUnsafe(sent, Effect.succeed(init.signal));
          return new Promise<Response>(() => {});
        };
        const waiting = yield* Effect.forkChild(window.handOver);
        const signal = yield* Deferred.await(sent);
        yield* TestClock.adjust(HANDOVER_WITHIN);
        assert.strictEqual(yield* Fiber.join(waiting), "not-handed");
        assert.isTrue(signal?.aborted);
      }),
    ),
  );

  it.effect("does not wait longer for a token, whose refresh runs on to its end", () =>
    withWindow(({ window, app, requests }) =>
      Effect.gen(function* () {
        const asked = yield* Deferred.make<void>();
        const answer = yield* Deferred.make<void>();
        const refreshed = yield* Deferred.make<void>();
        app.handover = Deferred.succeed(asked, undefined).pipe(
          Effect.andThen(Deferred.await(answer)),
          Effect.andThen(Deferred.succeed(refreshed, undefined)),
          Effect.as(Option.some(HANDOVER)),
        );
        const waiting = yield* Effect.forkChild(window.handOver);
        yield* Deferred.await(asked);
        yield* TestClock.adjust(HANDOVER_WITHIN);
        assert.strictEqual(yield* Fiber.join(waiting), "not-handed");
        yield* Deferred.succeed(answer, undefined);
        yield* Deferred.await(refreshed);
        assert.lengthOf(requests, 0);
      }),
    ),
  );

  it.effect("tries once more a minute after a 503, and never a third time", () =>
    withWindow(({ window, server, requests, settled, settledTimes }) =>
      Effect.gen(function* () {
        server.answer = answering(503);
        yield* window.handOver;
        assert.deepStrictEqual(settled, ["unavailable"]);
        yield* TestClock.adjust(AGAIN_AFTER_UNAVAILABLE);
        yield* settledTimes(2);
        assert.deepStrictEqual(settled, ["unavailable", "unavailable"]);
        yield* TestClock.adjust(AGAIN_AFTER_UNAVAILABLE);
        assert.lengthOf(requests, 2);
      }),
    ),
  );

  it.effect("says when the try a minute after a 503 signed the window in", () =>
    withWindow(({ window, server, later, settled, settledTimes }) =>
      Effect.gen(function* () {
        server.answer = answering(503);
        yield* window.handOver;
        server.answer = answering(204);
        yield* TestClock.adjust(AGAIN_AFTER_UNAVAILABLE);
        yield* settledTimes(2);
        yield* Effect.yieldNow;
        assert.deepStrictEqual(settled, ["unavailable", "handed"]);
        assert.strictEqual(later.times, 1);
      }),
    ),
  );

  it.effect("leaves the try after a 503 out once the window was signed in meanwhile", () =>
    withWindow(({ window, server, requests, later }) =>
      Effect.gen(function* () {
        server.answer = answering(503);
        yield* window.handOver;
        server.answer = answering(204);
        assert.strictEqual(yield* window.handOver, "handed");
        yield* TestClock.adjust(AGAIN_AFTER_UNAVAILABLE);
        // Hand-overs run one at a time, so this one comes after a try the minute would have begun.
        yield* window.handOver;
        assert.lengthOf(requests, 3);
        assert.strictEqual(later.times, 0);
      }),
    ),
  );

  it.effect("sends nothing without the grant, a session or a token, and never fails the app", () =>
    withWindow(({ window, app, requests, marked }) =>
      Effect.gen(function* () {
        app.granted = false;
        assert.strictEqual(yield* window.handOver, "not-handed");
        app.granted = true;
        app.handover = Effect.fail(new AuthUnreachableError({ operation: "refresh" }));
        assert.strictEqual(yield* window.handOver, "not-handed");
        app.sessionId = undefined;
        assert.strictEqual(yield* window.handOver, "not-handed");
        assert.lengthOf(requests, 0);
        assert.isFalse(yield* marked);
      }),
    ),
  );
});

describe("WindowSignIn.takeOut", () => {
  it.effect("leaves a window the app never signed in as it is, as without the hand-over", () =>
    withWindow(({ window, app, server, partition }) =>
      Effect.gen(function* () {
        app.granted = false;
        yield* window.handOver;
        app.granted = true;
        for (const status of [401, 404, 503]) {
          server.answer = answering(status);
          yield* window.handOver;
        }
        app.sessionId = undefined;
        yield* window.takeOut;
        assert.deepStrictEqual(partition.steps, []);
      }),
    ),
  );

  it.effect("takes every cookie out once the session ended, and only once", () =>
    withWindow(({ window, app, partition, marked }) =>
      Effect.gen(function* () {
        yield* window.handOver;
        yield* window.takeOut;
        assert.deepStrictEqual(partition.steps, []);
        app.sessionId = undefined;
        yield* window.takeOut;
        yield* window.takeOut;
        assert.deepStrictEqual(partition.steps, ["cookies"]);
        assert.isFalse(yield* marked);
      }),
    ),
  );

  it.effect("clears a window whose hand-over got no answer, since it may hold the cookies", () =>
    withWindow(({ window, app, server, partition }) =>
      Effect.gen(function* () {
        server.answer = () => Promise.reject(new Error("offline"));
        yield* window.handOver;
        app.sessionId = undefined;
        yield* window.takeOut;
        assert.deepStrictEqual(partition.steps, ["cookies"]);
      }),
    ),
  );

  it.effect("keeps the window through a new sign-in without a sign-out", () =>
    withWindow(({ window, app, server, partition }) =>
      Effect.gen(function* () {
        yield* window.handOver;
        app.sessionId = "session-2";
        server.answer = answering(401);
        yield* window.handOver;
        yield* window.takeOut;
        assert.deepStrictEqual(partition.steps, []);
        app.sessionId = undefined;
        yield* window.takeOut;
        assert.deepStrictEqual(partition.steps, ["cookies"]);
      }),
    ),
  );

  it.effect("empties the window for another account's sign-in without a sign-out", () =>
    withWindow(({ window, app, requests, partition, marked }) =>
      Effect.gen(function* () {
        yield* window.handOver;
        app.sessionId = "session-2";
        app.otherAccount = true;
        assert.strictEqual(yield* window.handOver, "handed");
        assert.deepStrictEqual(partition.steps, ["cookies"]);
        assert.lengthOf(requests, 2);
        assert.isTrue(yield* marked);
        // Its next hand-over, as after a restart, keeps the window.
        assert.strictEqual(yield* window.handOver, "handed");
        assert.deepStrictEqual(partition.steps, ["cookies"]);
      }),
    ),
  );

  it.effect("empties the window for another account whose sign-in has no hand-over", () =>
    withWindow(({ window, app, partition }) =>
      Effect.gen(function* () {
        yield* window.handOver;
        app.sessionId = "session-2";
        app.otherAccount = true;
        app.granted = false;
        assert.strictEqual(yield* window.handOver, "not-handed");
        assert.deepStrictEqual(partition.steps, ["cookies"]);
      }),
    ),
  );

  it.effect("clears the whole storage when a cookie stays or the clearing fails", () =>
    withWindow(({ window, app, partition, marked }) =>
      Effect.gen(function* () {
        for (const left of [1, "fails"] as const) {
          app.sessionId = "session-1";
          yield* window.handOver;
          app.sessionId = undefined;
          partition.cookies = 2;
          partition.afterCookies = left;
          partition.steps.length = 0;
          yield* window.takeOut;
          assert.deepStrictEqual(partition.steps, ["cookies", "all"]);
          assert.isFalse(yield* marked);
        }
      }),
    ),
  );

  it.effect("tries a clearing that failed again, before the next account's hand-over", () =>
    withWindow(({ window, app, requests, partition, marked }) =>
      Effect.gen(function* () {
        yield* window.handOver;
        app.sessionId = undefined;
        partition.afterCookies = "fails";
        partition.afterAll = "fails";
        yield* window.takeOut;
        assert.isTrue(yield* marked);
        // Another account signs in: nothing is handed over while the old cookies stay.
        app.sessionId = "session-2";
        assert.strictEqual(yield* window.handOver, "not-handed");
        assert.lengthOf(requests, 1);
        partition.afterAll = 0;
        assert.strictEqual(yield* window.handOver, "handed");
        assert.strictEqual(partition.cookies, 0);
        assert.lengthOf(requests, 2);
      }),
    ),
  );

  it.effect(
    "holds the window while it clears, and until the ended session's cookies are gone",
    () =>
      withWindow(({ window, app, partition, holds }) =>
        Effect.gen(function* () {
          yield* window.takeOut;
          yield* window.handOver;
          yield* window.takeOut;
          assert.deepStrictEqual(holds, []);
          // The sign-out, a try again and another account's sign-in: each fails, and none frees it.
          app.sessionId = undefined;
          partition.afterCookies = "fails";
          partition.afterAll = 1;
          yield* window.takeOut;
          assert.deepStrictEqual(holds, ["clearing", "stayed"]);
          yield* window.takeOut;
          app.sessionId = "session-2";
          app.otherAccount = true;
          yield* window.handOver;
          assert.strictEqual(holds.at(-1), "stayed");
          assert.notInclude(holds, "free");
          partition.afterAll = 0;
          yield* window.handOver;
          assert.deepStrictEqual(holds.slice(-2), ["clearing", "free"]);
        }),
      ),
  );

  it.effect("holds the window when another account's sign-in cannot empty it", () =>
    withWindow(({ window, app, partition, requests, holds }) =>
      Effect.gen(function* () {
        yield* window.handOver;
        app.sessionId = "session-2";
        app.otherAccount = true;
        partition.afterCookies = "fails";
        partition.afterAll = "fails";
        assert.strictEqual(yield* window.handOver, "not-handed");
        assert.deepStrictEqual(holds, ["clearing", "stayed"]);
        assert.lengthOf(requests, 1);
      }),
    ),
  );

  it.effect("waits for a hand-over under way, so its cookies go too", () =>
    withWindow(({ window, app, server, partition }) =>
      Effect.gen(function* () {
        const sent = yield* Deferred.make<void>();
        const answer = Promise.withResolvers<Response>();
        server.answer = () => {
          Deferred.doneUnsafe(sent, Effect.void);
          return answer.promise;
        };
        const handing = yield* Effect.forkChild(window.handOver);
        yield* Deferred.await(sent);
        app.sessionId = undefined;
        const taking = yield* Effect.forkChild(window.takeOut);
        assert.deepStrictEqual(partition.steps, []);
        partition.cookies = 4;
        answer.resolve(new Response(null, { status: 204 }));
        yield* Fiber.join(handing);
        yield* Fiber.join(taking);
        assert.deepStrictEqual(partition.steps, ["cookies"]);
        assert.strictEqual(partition.cookies, 0);
      }),
    ),
  );
});

describe("WindowSignIn.beforeRequest", () => {
  it.effect("hands over once for a page's visit of Auth's sign-in without its cookie", () =>
    withWindow(({ window, requests, partition, settled }) =>
      Effect.gen(function* () {
        yield* window.beforeRequest({ ...VISIT, resourceType: "xhr" });
        yield* window.beforeRequest({ ...VISIT, url: "https://auth.example.test/other" });
        assert.lengthOf(requests, 0);
        yield* window.beforeRequest(VISIT);
        assert.lengthOf(requests, 1);
        assert.deepStrictEqual(settled, ["handed"]);
        partition.signedIn = true;
        yield* window.beforeRequest(VISIT);
        assert.lengthOf(requests, 1);
      }),
    ),
  );

  it.effect("starts a visit anew after a hand-over, since its cookies were read before", () =>
    withWindow(({ window, server, partition }) =>
      Effect.gen(function* () {
        const signing: PartitionFetch = () => {
          partition.signedIn = true;
          return Promise.resolve(new Response(null, { status: 204 }));
        };
        server.answer = signing;
        assert.isTrue(yield* window.beforeRequest(VISIT));
        // The new request finds the cookie and goes on, so nothing repeats.
        assert.isFalse(yield* window.beforeRequest(VISIT));
        // A cookie the window did not keep starts nothing anew.
        partition.signedIn = false;
        server.answer = answering(204);
        assert.isFalse(yield* window.beforeRequest(VISIT));
      }),
    ),
  );

  it.effect("starts a visit anew that waited for the app's own hand-over", () =>
    withWindow(({ window, server, partition, requests }) =>
      Effect.gen(function* () {
        const sent = yield* Deferred.make<void>();
        const answer = Promise.withResolvers<Response>();
        server.answer = () => {
          Deferred.doneUnsafe(sent, Effect.void);
          return answer.promise;
        };
        const handing = yield* Effect.forkChild(window.handOver);
        yield* Deferred.await(sent);
        const visiting = yield* Effect.forkChild(window.beforeRequest(VISIT), {
          startImmediately: true,
        });
        partition.signedIn = true;
        answer.resolve(new Response(null, { status: 204 }));
        yield* Fiber.join(handing);
        assert.isTrue(yield* Fiber.join(visiting));
        assert.lengthOf(requests, 1);
      }),
    ),
  );

  it.effect("does not wait again right after a hand-over that did not sign the window in", () =>
    withWindow(({ window, server, requests }) =>
      Effect.gen(function* () {
        for (const status of [404, 503]) {
          requests.length = 0;
          server.answer = answering(status);
          yield* window.handOver;
          assert.isFalse(yield* window.beforeRequest(VISIT));
          assert.lengthOf(requests, 1);
          // A later visit asks again.
          yield* TestClock.adjust(HANDOVER_WITHIN);
          yield* window.beforeRequest(VISIT);
          assert.lengthOf(requests, 2);
        }
      }),
    ),
  );

  it.effect("asks no more for a session Auth refused, and asks for a new one", () =>
    withWindow(({ window, app, requests, server }) =>
      Effect.gen(function* () {
        server.answer = answering(401);
        yield* window.beforeRequest(VISIT);
        yield* window.beforeRequest(VISIT);
        assert.lengthOf(requests, 1);
        app.sessionId = "session-2";
        yield* window.beforeRequest(VISIT);
        assert.lengthOf(requests, 2);
      }),
    ),
  );

  it.effect("does nothing without the grant, and lets the page go on after its limit", () =>
    withWindow(({ window, app, requests, server }) =>
      Effect.gen(function* () {
        app.granted = false;
        yield* window.beforeRequest(VISIT);
        assert.lengthOf(requests, 0);
        app.granted = true;
        const sent = yield* Deferred.make<void>();
        server.answer = () => {
          Deferred.doneUnsafe(sent, Effect.void);
          return new Promise<Response>(() => {});
        };
        const visiting = yield* Effect.forkChild(window.beforeRequest(VISIT));
        yield* Deferred.await(sent);
        yield* TestClock.adjust(HANDOVER_WITHIN);
        yield* Fiber.join(visiting);
      }),
    ),
  );
});

describe("isSignInVisit", () => {
  const visit = (url: string, method = "GET", resourceType = "mainFrame") =>
    isSignInVisit({ url, method, resourceType }, ENDPOINT);

  it("is the window's own top-level GET of Auth's authorization endpoint, with any query", () => {
    assert.isTrue(visit(`${ENDPOINT}?client_id=dashboard&state=s`));
    assert.isTrue(visit(ENDPOINT));
  });

  it("is no other page, method, frame or host", () => {
    assert.isFalse(visit(`${ENDPOINT}/more`));
    assert.isFalse(visit("https://auth.example.test/realms/workspace/account"));
    assert.isFalse(visit(ENDPOINT, "POST"));
    assert.isFalse(visit(ENDPOINT, "GET", "subFrame"));
    assert.isFalse(visit(ENDPOINT, "GET", "xhr"));
    assert.isFalse(visit("https://auth.example.test.evil.test/realms/workspace/protocol/auth"));
    assert.isFalse(visit("not an address"));
  });
});
