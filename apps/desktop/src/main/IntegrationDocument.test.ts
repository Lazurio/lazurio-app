import { assert, describe, expectTypeOf, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import type * as Electron from "electron";
import type { AuthState } from "./AuthClient.ts";
import { signInFromDocument } from "./IntegrationDocument.ts";

expectTypeOf<Electron.WebContents>().toExtend<
  Parameters<typeof signInFromDocument>[0]["contents"]
>();

const origin = "https://launchpad.example.lazurio.io";
const fixture = Effect.gen(function* () {
  const account = yield* SubscriptionRef.make<AuthState>("signedIn");
  const ready = yield* Deferred.make<string>();
  const frame = {
    origin,
    url: origin + "/integrations/app/calendar",
    detached: false,
    isDestroyed: () => false,
  };
  const page = {
    frame,
    focused: true,
    loading: false,
    session: "one",
    generation: 1,
    delivered: 0,
  };
  const listeners = new Map<string, (event: { isMainFrame: boolean }) => void>();
  const contents = {
    get mainFrame() {
      return page.frame;
    },
    isDestroyed: () => false,
    isLoadingMainFrame: () => page.loading,
    isFocused: () => page.focused,
    getURL: () => page.frame.url,
    on: (event: string, handler: (event: { isMainFrame: boolean }) => void) => {
      listeners.set(event, handler);
    },
    off: (event: string, handler: (event: { isMainFrame: boolean }) => void) => {
      if (listeners.get(event) === handler) listeners.delete(event);
    },
  };
  const source = {
    contents,
    frame,
    origin,
    address: frame.url,
    documentId: 1,
    currentDocumentId: () => page.generation,
    sessionId: "one",
    auth: {
      sessionId: Effect.sync(() => Option.fromNullishOr(page.session || undefined)),
      changes: SubscriptionRef.changes(account),
    },
  };
  const run = signInFromDocument(source, (host, uri) =>
    Effect.sync(() => {
      assert.strictEqual(host, origin);
      return {
        state: Redacted.make("test-state"),
        open: Deferred.succeed(ready, uri),
        deliver: (answer) =>
          Effect.sync(() => {
            assert.isFalse(JSON.stringify(answer).includes("synthetic"));
            page.delivered++;
          }),
      };
    }),
  );
  return { source, page, listeners, account, ready, run };
});

const browser = async (uri: string) => {
  try {
    // @effect-diagnostics-next-line globalFetch:off - A synthetic browser visiting the local receiver.
    return (await fetch(uri + "?state=test-state&code=synthetic")).status;
  } catch {
    return undefined;
  }
};
const visit = (uri: string) => Effect.promise(() => browser(uri));

describe("Integration sign-in document lifetime", () => {
  it.effect(
    "checks the main frame, exact Environment, session, generation and focus before preparation",
    () =>
      Effect.gen(function* () {
        const { source, page } = yield* fixture;
        const prepare = () => Effect.fail("prepared" as const);
        const refused = (from: typeof source) =>
          signInFromDocument(from, prepare).pipe(
            Effect.flip,
            Effect.map((failure) => {
              assert.notStrictEqual(failure, "prepared");
            }),
          );
        yield* refused({ ...source, frame: { ...page.frame } });
        yield* refused({ ...source, origin: "https://launchpad.other.lazurio.io" });
        yield* refused({ ...source, documentId: 0 });
        yield* refused({ ...source, sessionId: "old" });
        page.focused = false;
        yield* refused(source);
        page.focused = true;
        page.loading = true;
        yield* refused(source);
        page.loading = false;
        for (const address of [
          origin + "/oauth2/start",
          origin + "/integrations-other",
          "https://example.org/integrations",
          "https://t3code.example.lazurio.io/integrations",
          "https://launchpad.example.lazurio.io:8443/integrations",
        ]) {
          page.frame.url = address;
          page.frame.origin = new URL(address).origin;
          yield* refused({ ...source, origin: page.frame.origin, address });
        }
      }),
  );

  it.effect("allows browser focus and unrelated subframe navigation, then removes observers", () =>
    Effect.gen(function* () {
      const { page, run, ready, listeners } = yield* fixture;
      const waiting = yield* Effect.forkChild(run);
      const uri = yield* Deferred.await(ready);
      page.focused = false;
      listeners.get("did-start-navigation")?.({ isMainFrame: false });
      assert.strictEqual(yield* visit(uri), 204);
      yield* Fiber.join(waiting);
      assert.strictEqual(page.delivered, 1);
      assert.strictEqual(listeners.size, 0);
      assert.isUndefined(yield* visit(uri));
    }),
  );

  it.effect(
    "cancels the waiting browser on navigation, close, crash, sign-out or a new sign-in",
    () =>
      Effect.gen(function* () {
        for (const event of [
          "did-start-navigation",
          "destroyed",
          "render-process-gone",
          "logout",
          "replacement",
        ]) {
          const { page, run, account, ready, listeners } = yield* fixture;
          const waiting = yield* Effect.forkChild(Effect.flip(run));
          const uri = yield* Deferred.await(ready);
          if (event === "logout" || event === "replacement") {
            page.session = event === "logout" ? "" : "two";
            yield* SubscriptionRef.set(account, event === "logout" ? "signedOut" : "signedIn");
          } else {
            listeners.get(event)?.({ isMainFrame: true });
          }
          assert.strictEqual((yield* Fiber.join(waiting))._tag, "IntegrationDocumentLost");
          assert.strictEqual(page.delivered, 0);
          assert.strictEqual(listeners.size, 0);
          assert.isUndefined(yield* visit(uri));
        }
      }),
  );

  it.effect(
    "rechecks the initiating document before launch and before delivery without waiting for events",
    () =>
      Effect.gen(function* () {
        const first = yield* fixture;
        const failure = yield* Effect.flip(
          signInFromDocument(first.source, () =>
            Effect.sync(() => {
              first.page.generation++;
              return {
                state: Redacted.make("test-state"),
                open: Effect.die("unexpected launch"),
                deliver: () => Effect.die("unexpected delivery"),
              };
            }),
          ),
        );
        assert.strictEqual(failure._tag, "IntegrationDocumentLost");
        assert.strictEqual(first.listeners.size, 0);

        for (const change of ["frame", "session", "reload", "detached"]) {
          const { page, run, ready, listeners } = yield* fixture;
          const waiting = yield* Effect.forkChild(Effect.flip(run));
          const uri = yield* Deferred.await(ready);
          if (change === "frame") page.frame = { ...page.frame };
          if (change === "session") page.session = "two";
          if (change === "reload") page.generation++;
          if (change === "detached") page.frame.detached = true;
          yield* visit(uri);
          assert.strictEqual((yield* Fiber.join(waiting))._tag, "IntegrationDocumentLost");
          assert.strictEqual(page.delivered, 0);
          assert.strictEqual(listeners.size, 0);
        }
      }),
  );

  it.effect(
    "interrupts pending preparation or delivery and keeps both inside the same deadline",
    () =>
      Effect.gen(function* () {
        for (const phase of ["preparation", "delivery", "expiry"]) {
          const { source, ready, listeners } = yield* fixture;
          const delivering = yield* Deferred.make<void>();
          const interrupted = yield* Deferred.make<void>();
          const hold = (notify: () => void) =>
            Effect.callback<never>(() => {
              notify();
              return Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid);
            });
          const run = signInFromDocument(source, (_, uri) =>
            Effect.gen(function* () {
              if (phase === "preparation") {
                return yield* hold(() => Deferred.doneUnsafe(ready, Effect.succeed(uri)));
              }
              return {
                state: Redacted.make("test-state"),
                open: Deferred.succeed(ready, uri),
                deliver: () => hold(() => Deferred.doneUnsafe(delivering, Effect.void)),
              };
            }),
          );
          const waiting = yield* Effect.forkChild(Effect.flip(run));
          const uri = yield* Deferred.await(ready);
          if (phase !== "preparation") {
            yield* TestClock.adjust("9 minutes");
            assert.strictEqual(yield* visit(uri), 204);
            yield* Deferred.await(delivering);
          }
          if (phase === "expiry") yield* TestClock.adjust("1 minute");
          else listeners.get("did-start-navigation")?.({ isMainFrame: true });
          const failure = yield* Fiber.join(waiting);
          if (phase === "expiry") {
            assert.strictEqual(failure._tag, "IntegrationReturnError");
            if (failure._tag === "IntegrationReturnError")
              assert.strictEqual(failure.reason, "expired");
          } else assert.strictEqual(failure._tag, "IntegrationDocumentLost");
          assert.isTrue(yield* Deferred.isDone(interrupted), phase);
          assert.isUndefined(yield* visit(uri));
          assert.strictEqual(listeners.size, 0);
        }
      }),
  );
});
