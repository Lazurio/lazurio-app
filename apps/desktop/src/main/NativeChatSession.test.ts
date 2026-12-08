import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  AuthUnreachableError,
  NativeChatPairingAuthError,
  SignedOutError,
  type AuthClientShape,
  type AuthState,
} from "./AuthClient.ts";
import {
  DEFAULT_REPAIR_LEAD_MS,
  make,
  NativeChatSession,
  NativeChatSessionError,
  RETRY_BACKOFF_MS,
} from "./NativeChatSession.ts";
import {
  DEFAULT_EXCHANGE_PATH,
  DEFAULT_WS_PATH,
  NativeChatTransportError,
  type DpopKeyPair,
  type DpopSessionGrant,
  type EnvironmentChatTarget,
  type NativeChatTransportShape,
  type NativeChatWebSocket,
  type NativeChatWebSocketClose,
  type PairingDescriptor,
  type WebSocketTicket,
} from "./NativeChatTransport.ts";
import type { Keystore } from "./NodeKeys.ts";

const isSessionError = Schema.is(NativeChatSessionError);

const TARGET: EnvironmentChatTarget = {
  environmentId: "env-spike-session-01",
  launchpadOrigin: "https://launchpad.spike-env.example.lazurio.io",
  chatOrigin: "https://t3code.spike-env.example.lazurio.io",
};

const EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;

const fakeKeystore = (overrides: Partial<Keystore> = {}): Keystore => ({
  available: () => true,
  backend: () => undefined,
  seal: (text) =>
    new TextEncoder().encode(`sealed:${Base64Url.encode(new TextEncoder().encode(text))}`),
  open: (sealed) => {
    const text = new TextDecoder().decode(sealed);
    if (!text.startsWith("sealed:")) throw new Error("not sealed");
    const decoded = Base64Url.decodeString(text.slice("sealed:".length));
    if (decoded._tag === "Failure") throw new Error("bad base64url");
    return decoded.success;
  },
  ...overrides,
});

interface FakeWsController {
  readonly ws: NativeChatWebSocket;
  readonly sent: Array<string>;
  readonly sessionId: string;
  readonly keyPair: DpopKeyPair;
  readonly serverClose: (code: number, reason: string) => Effect.Effect<void>;
  readonly isClosed: () => boolean;
}

const makeFakeWs = (sessionId: string, keyPair: DpopKeyPair) =>
  Effect.gen(function* () {
    const inbox = yield* Queue.unbounded<string, Cause.Done>();
    const closedDeferred = yield* Deferred.make<NativeChatWebSocketClose>();
    const sent: Array<string> = [];
    let closed = false;

    const finish = (info: NativeChatWebSocketClose) => {
      if (closed) return;
      closed = true;
      Deferred.doneUnsafe(closedDeferred, Effect.succeed(info));
      Queue.endUnsafe(inbox);
    };

    const ws: NativeChatWebSocket = {
      redactedUrl: `wss://t3code.spike-env.example.lazurio.io${DEFAULT_WS_PATH}`,
      send: (payload) =>
        Effect.suspend(() => {
          if (closed)
            return Effect.fail(new NativeChatTransportError({ reason: "websocket-closed" }));
          sent.push(payload);
          return Effect.void;
        }),
      messages: Stream.fromQueue(inbox),
      close: (code = 1000, reason = "") => Effect.sync(() => finish({ code, reason })),
      awaitClose: Deferred.await(closedDeferred),
    };

    return {
      ws,
      sent,
      sessionId,
      keyPair,
      serverClose: (code: number, reason: string) => Effect.sync(() => finish({ code, reason })),
      isClosed: () => closed,
    } satisfies FakeWsController;
  });

interface Harness {
  readonly authState: SubscriptionRef.SubscriptionRef<AuthState>;
  readonly auth: Pick<AuthClientShape, "state" | "changes" | "nativeChatPairingToken">;
  readonly transport: NativeChatTransportShape;
  readonly storageDir: string;
  readonly sessionFile: string;
  readonly keysUsed: Array<DpopKeyPair>;
  readonly sockets: Array<FakeWsController>;
  readonly revokedOnServer: Array<string>;
  readonly counts: {
    pair: number;
    exchange: number;
    renew: number;
    ticket: number;
    connectWs: number;
  };
  readonly settings: {
    authTokenOutcome: "ok" | "scope-not-granted" | "signed-out" | "unreachable";
    pairFailure: NativeChatTransportError | undefined;
    exchangeFailure: NativeChatTransportError | undefined;
    renewFailure: NativeChatTransportError | undefined;
    ticketFailure: NativeChatTransportError | undefined;
    pairGate: Deferred.Deferred<void> | undefined;
    onPairEntered: (() => void) | undefined;
    exchangeGate: Deferred.Deferred<void> | undefined;
    onExchangeEntered: (() => void) | undefined;
    renewGate: Deferred.Deferred<void> | undefined;
    onRenewEntered: (() => void) | undefined;
    renewUninterruptible: boolean;
    wallClockOffsetMs: number;
    accessTokenTtlMs: number;
    sessionTtlMs: number;
  };
  readonly nowMs: Effect.Effect<number>;
}

const makeHarness = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const storageDir = yield* fileSystem.makeTempDirectoryScoped();
  const sessionFile = path.join(
    storageDir,
    `${Base64Url.encode(TARGET.environmentId)}.chat.sealed`,
  );
  const authState = yield* SubscriptionRef.make<AuthState>("signedIn");

  let tokenSeq = 0;
  let sessionSeq = 0;
  let renewSeq = 0;
  const keysUsed: Array<DpopKeyPair> = [];
  const sockets: Array<FakeWsController> = [];
  const revokedOnServer: Array<string> = [];
  const sessionByAccessToken = new Map<string, string>();
  const counts = { pair: 0, exchange: 0, renew: 0, ticket: 0, connectWs: 0 };

  const settings: Harness["settings"] = {
    authTokenOutcome: "ok",
    pairFailure: undefined,
    exchangeFailure: undefined,
    renewFailure: undefined,
    ticketFailure: undefined,
    pairGate: undefined,
    onPairEntered: undefined,
    exchangeGate: undefined,
    onExchangeEntered: undefined,
    renewGate: undefined,
    onRenewEntered: undefined,
    renewUninterruptible: false,
    wallClockOffsetMs: 0,
    accessTokenTtlMs: 300_000,
    sessionTtlMs: EIGHT_HOURS_MS,
  };

  const nowMs = Clock.currentTimeMillis.pipe(Effect.map((ms) => ms + settings.wallClockOffsetMs));

  const auth: Harness["auth"] = {
    state: SubscriptionRef.get(authState),
    changes: SubscriptionRef.changes(authState),
    nativeChatPairingToken: Effect.gen(function* () {
      const state = yield* SubscriptionRef.get(authState);
      if (state === "signedOut" || settings.authTokenOutcome === "signed-out") {
        return yield* new SignedOutError();
      }
      if (settings.authTokenOutcome === "scope-not-granted") {
        return yield* new NativeChatPairingAuthError({ reason: "scope-not-granted" });
      }
      if (settings.authTokenOutcome === "unreachable") {
        return yield* new AuthUnreachableError({ operation: "refresh", status: 503 });
      }
      tokenSeq += 1;
      return Redacted.make(`pairing-token-secret-${tokenSeq}`, {
        label: "nativeChatPairingToken",
      });
    }),
  };

  const transport: NativeChatTransportShape = {
    pair: (target, _pairingToken) =>
      Effect.gen(function* () {
        counts.pair += 1;
        settings.onPairEntered?.();
        if (settings.pairGate !== undefined) {
          yield* Deferred.await(settings.pairGate);
        }
        if (settings.pairFailure !== undefined) return yield* settings.pairFailure;
        return {
          environmentId: target.environmentId,
          chatOrigin: target.chatOrigin,
          bootstrapCredential: Redacted.make(`bootstrap-secret-${counts.pair}`),
          exchangePath: DEFAULT_EXCHANGE_PATH,
          expiresInSeconds: 60,
        } satisfies PairingDescriptor;
      }),

    exchangeBootstrap: (_target, _descriptor, dpopKeyPair) =>
      Effect.gen(function* () {
        counts.exchange += 1;
        keysUsed.push(dpopKeyPair);
        settings.onExchangeEntered?.();
        if (settings.exchangeGate !== undefined) {
          yield* Deferred.await(settings.exchangeGate);
        }
        if (settings.exchangeFailure !== undefined) return yield* settings.exchangeFailure;
        sessionSeq += 1;
        const current = yield* nowMs;
        const sessionId = `session-gen-${sessionSeq}`;
        const access = `access-token-secret-${sessionSeq}`;
        sessionByAccessToken.set(access, sessionId);
        return {
          sessionId,
          accessToken: Redacted.make(access),
          refreshToken: Redacted.make(`refresh-token-secret-${sessionSeq}`),
          accessTokenExpiresAtMs: current + settings.accessTokenTtlMs,
          sessionExpiresAtMs: current + settings.sessionTtlMs,
        } satisfies DpopSessionGrant;
      }),

    renewAccessToken: (_target, _refreshToken, sessionId, dpopKeyPair) => {
      const work = Effect.gen(function* () {
        counts.renew += 1;
        settings.onRenewEntered?.();
        if (settings.renewGate !== undefined) {
          yield* Deferred.await(settings.renewGate);
        }
        if (settings.renewFailure !== undefined) return yield* settings.renewFailure;
        if (dpopKeyPair.isDestroyed()) {
          return yield* new NativeChatTransportError({ reason: "key-destroyed" });
        }
        renewSeq += 1;
        const current = yield* nowMs;
        const access = `renewed-access-secret-${sessionId}-${renewSeq}`;
        sessionByAccessToken.set(access, sessionId);
        return {
          sessionId,
          accessToken: Redacted.make(access),
          refreshToken: Redacted.make(`renewed-refresh-secret-${sessionId}-${renewSeq}`),
          accessTokenExpiresAtMs: current + settings.accessTokenTtlMs,
          sessionExpiresAtMs: current + settings.sessionTtlMs,
        } satisfies DpopSessionGrant;
      });
      return settings.renewUninterruptible ? Effect.uninterruptible(work) : work;
    },

    revokeSession: (_target, sessionId, dpopKeyPair, _accessToken) =>
      Effect.gen(function* () {
        if (dpopKeyPair.isDestroyed()) {
          return yield* new NativeChatTransportError({ reason: "key-destroyed" });
        }
        revokedOnServer.push(sessionId);
      }),

    issueWebSocketTicket: (_target, accessToken, dpopKeyPair) =>
      Effect.gen(function* () {
        counts.ticket += 1;
        if (dpopKeyPair.isDestroyed()) {
          return yield* new NativeChatTransportError({ reason: "key-destroyed" });
        }
        if (settings.ticketFailure !== undefined) return yield* settings.ticketFailure;
        const sessionId = sessionByAccessToken.get(Redacted.value(accessToken)) ?? "unknown";
        return {
          ticket: Redacted.make(`ticket-for-${sessionId}-${counts.ticket}`),
          expiresInSeconds: 30,
          wsPath: DEFAULT_WS_PATH,
        } satisfies WebSocketTicket;
      }),

    connectWebSocket: (_target, ticket, dpopKeyPair) =>
      Effect.gen(function* () {
        counts.connectWs += 1;
        const raw = Redacted.value(ticket.ticket);
        const match = /^ticket-for-(.+)-\d+$/u.exec(raw);
        const sessionId = match?.[1] ?? "unknown";
        const controller = yield* makeFakeWs(sessionId, dpopKeyPair);
        sockets.push(controller);
        return controller.ws;
      }),
  };

  return {
    authState,
    auth,
    transport,
    storageDir,
    sessionFile,
    keysUsed,
    sockets,
    revokedOnServer,
    counts,
    settings,
    nowMs,
  } satisfies Harness;
});

describe("NativeChatSession atomic <8h swap and decision 0252 revocation", () => {
  it.effect(
    "cancels in-flight renewal, advances generation, preserves threads, revokes old session, and destroys old key material on <8h silent re-pair",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness;
        const manager = yield* make({
          auth: h.auth,
          transport: h.transport,
          keystore: fakeKeystore(),
          storageDir: h.storageDir,
          allowWithoutKeystore: false,
          nowMs: h.nowMs,
        });

        const initial = yield* manager.connect(TARGET);
        assert.strictEqual(initial.credentialGeneration, 1);
        assert.strictEqual(initial.state.phase, "connected");
        yield* manager.subscribeThread(TARGET.environmentId, "thread-alpha");
        yield* manager.subscribeThread(TARGET.environmentId, "thread-beta");

        const gen1Key = h.keysUsed[0];
        const gen1Ws = h.sockets[0];
        assert.isDefined(gen1Key);
        assert.isDefined(gen1Ws);
        if (gen1Key === undefined || gen1Ws === undefined) return;
        assert.isFalse(gen1Key.isDestroyed());

        // Start an in-flight DPoP renewal for gen 1 and hold it open.
        const renewEntered = yield* Deferred.make<void>();
        const renewGate = yield* Deferred.make<void>();
        h.settings.onRenewEntered = () => Deferred.doneUnsafe(renewEntered, Effect.void);
        h.settings.renewGate = renewGate;
        const inFlightRenewal = yield* Effect.forkChild(
          manager.renewAccessToken(TARGET.environmentId),
        );
        yield* Deferred.await(renewEntered);

        // Trigger silent <8h re-pair: must cancel in-flight gen-1 renewal, swap to gen 2,
        // preserve threads, revoke gen-1 server session, and destroy gen-1 key material.
        const swapped = yield* manager.silentRePair(TARGET.environmentId);
        assert.strictEqual(swapped.credentialGeneration, 2);
        assert.deepStrictEqual(swapped.state, {
          phase: "connected",
          generation: 2,
          sessionId: "session-gen-2",
          activeThreads: ["thread-alpha", "thread-beta"],
        });

        // Gen 1 WS closed, gen 2 WS received both thread subscriptions automatically.
        assert.isTrue(gen1Ws.isClosed());
        const gen2Ws = h.sockets[1];
        assert.isDefined(gen2Ws);
        assert.deepStrictEqual(gen2Ws?.sent, [
          '{"type":"subscribe","threadId":"thread-alpha"}',
          '{"type":"subscribe","threadId":"thread-beta"}',
        ]);

        // Superseded gen-1 server session explicitly revoked and old DPoP key destroyed in memory.
        assert.deepStrictEqual(h.revokedOnServer, ["session-gen-1"]);
        assert.isTrue(gen1Key.isDestroyed());
        const signAfterDestroy = yield* Effect.flip(
          gen1Key.signProof({ method: "POST", url: TARGET.chatOrigin, nowMs: 1_000 }),
        );
        assert.strictEqual(signAfterDestroy.reason, "key-destroyed");

        // Sealed file on disk holds gen 2, never plaintext tokens, and leaves no .new file.
        const fs = yield* FileSystem.FileSystem;
        const sealedOnDisk = yield* fs.readFileString(h.sessionFile);
        assert.notInclude(sealedOnDisk, "access-token-secret-2");
        assert.notInclude(sealedOnDisk, "refresh-token-secret-2");
        assert.isFalse(yield* fs.exists(`${h.sessionFile}.new`));

        // Release gate and confirm the cancelled renewal fiber exits cleanly without touching gen 2.
        yield* Deferred.succeed(renewGate, undefined);
        yield* Fiber.await(inFlightRenewal);
        const after = yield* manager.snapshot(TARGET.environmentId);
        assert.strictEqual(after.credentialGeneration, 2);
        assert.strictEqual(
          after.state.phase === "connected" ? after.state.sessionId : "",
          "session-gen-2",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("automatically runs <8h silent re-pair on schedule before the 8-hour ceiling", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      h.settings.accessTokenTtlMs = EIGHT_HOURS_MS;
      const revoked = yield* Deferred.make<string>();
      const manager = yield* make({
        auth: h.auth,
        transport: h.transport,
        keystore: fakeKeystore(),
        storageDir: h.storageDir,
        allowWithoutKeystore: false,
        nowMs: h.nowMs,
        onSessionRevoked: (_envId, sessionId) =>
          Deferred.doneUnsafe(revoked, Effect.succeed(sessionId)),
      });

      yield* manager.connect(TARGET);
      yield* manager.subscribeThread(TARGET.environmentId, "thread-scheduled");
      assert.strictEqual((yield* manager.snapshot(TARGET.environmentId)).credentialGeneration, 1);

      // Advance TestClock to 7h30m (<8h re-pair trigger) and wait for gen-1 revocation event.
      yield* TestClock.adjust(Duration.millis(EIGHT_HOURS_MS - DEFAULT_REPAIR_LEAD_MS));
      assert.strictEqual(yield* Deferred.await(revoked), "session-gen-1");
      const after = yield* manager.snapshot(TARGET.environmentId);
      assert.strictEqual(after.credentialGeneration, 2);
      assert.deepStrictEqual(h.revokedOnServer, ["session-gen-1"]);
      assert.isTrue(h.keysUsed[0]?.isDestroyed());
      assert.deepStrictEqual(h.sockets[1]?.sent, [
        '{"type":"subscribe","threadId":"thread-scheduled"}',
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces decision 0252 revocation immediately after renewal and during Auth outage with bounded backoff",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness;
        const manager = yield* make({
          auth: h.auth,
          transport: h.transport,
          keystore: fakeKeystore(),
          storageDir: h.storageDir,
          allowWithoutKeystore: false,
          nowMs: h.nowMs,
        });

        yield* manager.connect(TARGET);
        // Perform a DPoP renewal first, then immediately revoke lease during an Auth outage!
        const renewed = yield* manager.renewAccessToken(TARGET.environmentId);
        assert.isTrue(renewed);

        h.settings.authTokenOutcome = "unreachable";
        const ws1 = h.sockets[0];
        assert.isDefined(ws1);
        if (ws1 === undefined) return;
        // Server tears down active WS on lease revocation (4401) while Auth is unreachable (503).
        const firstOutage = yield* (yield* manager.changes(TARGET.environmentId)).pipe(
          Stream.filter((state) => state.phase === "outage" && state.attempt === 1),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* ws1.serverClose(4401, "lease revoked");
        assert.isTrue(Option.isSome(yield* Fiber.join(firstOutage)));

        // Active WS is torn down and stays closed; bounded exponential backoff 15s -> 30s -> 60s -> 120s.
        const observedDelays: Array<number> = [];
        const expectedBackoffs = [...RETRY_BACKOFF_MS, 120_000];
        for (let index = 0; index < expectedBackoffs.length; index += 1) {
          const expectedDelay = expectedBackoffs[index] ?? 120_000;
          const snap = yield* manager.snapshot(TARGET.environmentId);
          assert.strictEqual(snap.state.phase, "outage");
          if (snap.state.phase === "outage") {
            observedDelays.push(snap.state.retryInMs);
            assert.strictEqual(snap.state.retryInMs, expectedDelay);
          }
          const nextAttempt = index + 2;
          const nextOutage =
            index < expectedBackoffs.length - 1
              ? yield* (yield* manager.changes(TARGET.environmentId)).pipe(
                  Stream.filter(
                    (state) => state.phase === "outage" && state.attempt === nextAttempt,
                  ),
                  Stream.runHead,
                  Effect.forkChild,
                )
              : undefined;
          yield* TestClock.adjust(Duration.millis(expectedDelay));
          if (nextOutage !== undefined) {
            assert.isTrue(Option.isSome(yield* Fiber.join(nextOutage)));
          }
        }
        assert.deepStrictEqual(observedDelays, [15_000, 30_000, 60_000, 120_000, 120_000]);

        // Auth recovers, Launchpad returns 403 -> wipes saved credential + key and stops retrying!
        const refusedEvent = yield* (yield* manager.changes(TARGET.environmentId)).pipe(
          Stream.filter((state) => state.phase === "refused"),
          Stream.runHead,
          Effect.forkChild,
        );
        h.settings.authTokenOutcome = "ok";
        h.settings.pairFailure = new NativeChatTransportError({
          reason: "http-status",
          status: 403,
        });
        yield* TestClock.adjust(Duration.millis(120_000));
        assert.isTrue(Option.isSome(yield* Fiber.join(refusedEvent)));

        const refused = yield* manager.snapshot(TARGET.environmentId);
        assert.deepStrictEqual(refused.state, {
          phase: "refused",
          status: 403,
          reason: "forbidden",
        });
        const fs = yield* FileSystem.FileSystem;
        assert.isFalse(yield* fs.exists(h.sessionFile));
        assert.isTrue(h.keysUsed[0]?.isDestroyed());

        // Advancing clock further triggers zero retry loops after 403.
        const pairsAfter403 = h.counts.pair;
        yield* TestClock.adjust(Duration.minutes(15));
        assert.strictEqual(h.counts.pair, pairsAfter403);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "immediately tears down WS, wipes saved credentials, and stops on server 4403 lease-revoked close",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness;
        const manager = yield* make({
          auth: h.auth,
          transport: h.transport,
          keystore: fakeKeystore(),
          storageDir: h.storageDir,
          allowWithoutKeystore: false,
          nowMs: h.nowMs,
        });

        yield* manager.connect(TARGET);
        const fs = yield* FileSystem.FileSystem;
        assert.isTrue(yield* fs.exists(h.sessionFile));

        const refusedEvent = yield* (yield* manager.changes(TARGET.environmentId)).pipe(
          Stream.filter((state) => state.phase === "refused"),
          Stream.runHead,
          Effect.forkChild,
        );
        const ws = h.sockets[0];
        assert.isDefined(ws);
        if (ws === undefined) return;
        yield* ws.serverClose(4403, "lease revoked");
        assert.isTrue(Option.isSome(yield* Fiber.join(refusedEvent)));

        const snap = yield* manager.snapshot(TARGET.environmentId);
        assert.deepStrictEqual(snap.state, {
          phase: "refused",
          status: 403,
          reason: "lease-revoked",
        });
        assert.isFalse(yield* fs.exists(h.sessionFile));
        assert.isTrue(h.keysUsed[0]?.isDestroyed());

        const pairsAfter = h.counts.pair;
        yield* TestClock.adjust(Duration.minutes(10));
        assert.strictEqual(h.counts.pair, pairsAfter);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("NativeChatSession edge cases (1 through 8)", () => {
  it.effect("edge case 1: machine sleep past expiry triggers immediate silent re-pair", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      h.settings.accessTokenTtlMs = EIGHT_HOURS_MS;
      const manager = yield* Effect.service(NativeChatSession).pipe(
        Effect.provideServiceEffect(
          NativeChatSession,
          make({
            auth: h.auth,
            transport: h.transport,
            keystore: fakeKeystore(),
            storageDir: h.storageDir,
            allowWithoutKeystore: false,
            nowMs: h.nowMs,
          }),
        ),
      );

      yield* manager.connect(TARGET);
      yield* manager.subscribeThread(TARGET.environmentId, "thread-sleep");

      // Simulate machine sleeping 10 hours past the 8-hour session expiry, then waking.
      h.settings.wallClockOffsetMs = 10 * 60 * 60 * 1000;
      yield* manager.handleSystemWake(TARGET.environmentId);

      const snap = yield* manager.snapshot(TARGET.environmentId);
      assert.strictEqual(snap.credentialGeneration, 2);
      assert.strictEqual(snap.state.phase, "connected");
      assert.deepStrictEqual(h.revokedOnServer, ["session-gen-1"]);
      assert.isTrue(h.keysUsed[0]?.isDestroyed());
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("edge case 2: forward and backward wall-clock jumps trigger proactive re-pair", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      h.settings.accessTokenTtlMs = EIGHT_HOURS_MS;
      const manager = yield* Effect.service(NativeChatSession).pipe(
        Effect.provideServiceEffect(
          NativeChatSession,
          make({
            auth: h.auth,
            transport: h.transport,
            keystore: fakeKeystore(),
            storageDir: h.storageDir,
            allowWithoutKeystore: false,
            nowMs: h.nowMs,
          }),
        ),
      );

      yield* manager.connect(TARGET);
      assert.strictEqual((yield* manager.snapshot(TARGET.environmentId)).credentialGeneration, 1);

      // Forward jump (+9h) past session expiry.
      h.settings.wallClockOffsetMs += 9 * 60 * 60 * 1000;
      yield* manager.handleSystemWake(TARGET.environmentId);
      assert.strictEqual((yield* manager.snapshot(TARGET.environmentId)).credentialGeneration, 2);

      // Move forward 4 hours normally, then jump wall clock BACKWARD by 3 hours:
      // remaining time would appear >8h if trusted blindly, so session proactively re-pairs.
      h.settings.wallClockOffsetMs += 4 * 60 * 60 * 1000;
      yield* manager.handleSystemWake(TARGET.environmentId);
      assert.strictEqual((yield* manager.snapshot(TARGET.environmentId)).credentialGeneration, 2);

      h.settings.wallClockOffsetMs -= 3 * 60 * 60 * 1000;
      yield* manager.handleSystemWake(TARGET.environmentId);
      assert.strictEqual((yield* manager.snapshot(TARGET.environmentId)).credentialGeneration, 3);
      assert.deepStrictEqual(h.revokedOnServer, ["session-gen-1", "session-gen-2"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "edge case 3: concurrent re-pair + sign-out wins cleanly, wipes credentials, and never resurrects session",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness;
        const manager = yield* make({
          auth: h.auth,
          transport: h.transport,
          keystore: fakeKeystore(),
          storageDir: h.storageDir,
          allowWithoutKeystore: false,
          nowMs: h.nowMs,
        });

        yield* manager.connect(TARGET);
        const exchangeEntered = yield* Deferred.make<void>();
        const exchangeGate = yield* Deferred.make<void>();
        h.settings.onExchangeEntered = () => Deferred.doneUnsafe(exchangeEntered, Effect.void);
        h.settings.exchangeGate = exchangeGate;

        const rePairFiber = yield* Effect.forkChild(
          Effect.flip(manager.silentRePair(TARGET.environmentId)),
        );
        yield* Deferred.await(exchangeEntered);

        // Concurrent sign-out while bootstrap exchange is mid-flight.
        yield* SubscriptionRef.set(h.authState, "signedOut");
        yield* manager.handleSignOut;

        // Release the in-flight exchange; sign-out must win and NEVER resurrect the session!
        yield* Deferred.succeed(exchangeGate, undefined);
        yield* Fiber.await(rePairFiber);

        const snap = yield* manager.snapshot(TARGET.environmentId);
        assert.deepStrictEqual(snap.state, { phase: "needs-sign-in", reason: "signed-out" });
        const fs = yield* FileSystem.FileSystem;
        assert.isFalse(yield* fs.exists(h.sessionFile));
        for (const key of h.keysUsed) assert.isTrue(key.isDestroyed());
        for (const sock of h.sockets) assert.isTrue(sock.isClosed());
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "edge case 4: partial swap failure (exchange failure or persist failure) leaves gen N intact and leaks no key",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness;
        let failNextSeal = false;
        const keystore = fakeKeystore({
          seal: (text) => {
            if (failNextSeal) throw new Error("keystore write error");
            return fakeKeystore().seal(text);
          },
        });
        const manager = yield* make({
          auth: h.auth,
          transport: h.transport,
          keystore,
          storageDir: h.storageDir,
          allowWithoutKeystore: false,
          nowMs: h.nowMs,
        });

        yield* manager.connect(TARGET);
        const fs = yield* FileSystem.FileSystem;
        const gen1SealedBefore = yield* fs.readFileString(h.sessionFile);

        // 4a: Pairing succeeds, bootstrap exchange fails with 503 -> candidate key destroyed, gen 1 file intact.
        h.settings.exchangeFailure = new NativeChatTransportError({
          reason: "http-status",
          status: 503,
        });
        const exchangeErr = yield* Effect.flip(manager.silentRePair(TARGET.environmentId));
        assert.isTrue(isSessionError(exchangeErr));
        assert.strictEqual(exchangeErr.reason, "outage");
        assert.strictEqual(h.keysUsed.length, 2);
        assert.isTrue(h.keysUsed[1]?.isDestroyed());
        assert.isFalse(h.keysUsed[0]?.isDestroyed());
        assert.strictEqual(yield* fs.readFileString(h.sessionFile), gen1SealedBefore);

        // 4b: Pairing + exchange succeed, atomic keystore persist fails -> candidate session revoked & key destroyed, gen 1 intact.
        h.settings.exchangeFailure = undefined;
        failNextSeal = true;
        const persistErr = yield* Effect.flip(manager.silentRePair(TARGET.environmentId));
        assert.strictEqual(persistErr.reason, "persist-failed");
        assert.isTrue(h.keysUsed[2]?.isDestroyed());
        assert.isFalse(h.keysUsed[0]?.isDestroyed());
        assert.strictEqual(yield* fs.readFileString(h.sessionFile), gen1SealedBefore);
        assert.isFalse(yield* fs.exists(`${h.sessionFile}.new`));
        assert.include(h.revokedOnServer, "session-gen-2");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("edge case 5: duplicate Environment entries are rejected or deduplicated cleanly", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      const manager = yield* Effect.service(NativeChatSession).pipe(
        Effect.provideServiceEffect(
          NativeChatSession,
          make({
            auth: h.auth,
            transport: h.transport,
            keystore: fakeKeystore(),
            storageDir: h.storageDir,
            allowWithoutKeystore: false,
            nowMs: h.nowMs,
          }),
        ),
      );

      yield* manager.registerEnvironment(TARGET);
      const dupId = yield* Effect.flip(manager.registerEnvironment(TARGET));
      assert.strictEqual(dupId.reason, "duplicate-environment");

      const dupOrigin = yield* Effect.flip(
        manager.registerEnvironment({
          environmentId: "env-different-id",
          launchpadOrigin: TARGET.launchpadOrigin,
          chatOrigin: TARGET.chatOrigin,
        }),
      );
      assert.strictEqual(dupOrigin.reason, "duplicate-environment");

      // Identical connect calls deduplicate to one slot and one WS.
      yield* manager.connect(TARGET);
      yield* manager.connect(TARGET);
      assert.strictEqual(h.counts.pair, 1);
      assert.strictEqual((yield* manager.listSnapshots).length, 1);

      // Conflicting origin for an existing environmentId is rejected.
      const conflicting = yield* Effect.flip(
        manager.connect({
          ...TARGET,
          chatOrigin: "https://t3code.other-env.example.lazurio.io",
        }),
      );
      assert.strictEqual(conflicting.reason, "duplicate-environment");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "edge case 6: stale renewal response arriving after swap is discarded and never overwrites generation N+1",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness;
        const discarded: Array<number> = [];
        const manager = yield* make({
          auth: h.auth,
          transport: h.transport,
          keystore: fakeKeystore(),
          storageDir: h.storageDir,
          allowWithoutKeystore: false,
          nowMs: h.nowMs,
          onStaleRenewalDiscarded: (_envId, staleGen) => discarded.push(staleGen),
        });

        yield* manager.connect(TARGET);

        // Hold a gen-1 renewal response in an uninterruptible network step until AFTER swap to gen 2.
        const renewEntered = yield* Deferred.make<void>();
        const renewGate = yield* Deferred.make<void>();
        h.settings.renewUninterruptible = true;
        h.settings.onRenewEntered = () => Deferred.doneUnsafe(renewEntered, Effect.void);
        h.settings.renewGate = renewGate;

        const staleRenewalFiber = yield* Effect.forkChild(
          manager.renewAccessToken(TARGET.environmentId),
        );
        yield* Deferred.await(renewEntered);

        // Advance generation 1 -> 2 while gen-1 renewal is still in flight.
        const swapped = yield* manager.silentRePair(TARGET.environmentId);
        assert.strictEqual(swapped.credentialGeneration, 2);

        // Now deliver the late gen-1 renewal response -> must be discarded!
        yield* Deferred.succeed(renewGate, undefined);
        const applied = yield* Fiber.join(staleRenewalFiber);
        assert.isFalse(applied);
        assert.deepStrictEqual(discarded, [1]);

        const diag = yield* manager.diagnostics(TARGET.environmentId);
        assert.strictEqual(diag.credentialGeneration, 2);
        assert.strictEqual(diag.staleRenewalsDiscarded, 1);
        const snap = yield* manager.snapshot(TARGET.environmentId);
        assert.strictEqual(
          snap.state.phase === "connected" ? snap.state.sessionId : "",
          "session-gen-2",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "edge case 7: revoked-while-offline wipes persisted credentials on 403 and never retries in a loop",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness;
        // First run connects and persists gen-1 sealed credentials on disk.
        const firstManager = yield* make({
          auth: h.auth,
          transport: h.transport,
          keystore: fakeKeystore(),
          storageDir: h.storageDir,
          allowWithoutKeystore: false,
          nowMs: h.nowMs,
        });
        yield* firstManager.connect(TARGET);
        const fs = yield* FileSystem.FileSystem;
        assert.isTrue(yield* fs.exists(h.sessionFile));

        // Machine went offline past expiry and access was revoked on Launchpad (403).
        h.settings.wallClockOffsetMs += 10 * 60 * 60 * 1000;
        h.settings.pairFailure = new NativeChatTransportError({
          reason: "http-status",
          status: 403,
        });

        const secondManager = yield* make({
          auth: h.auth,
          transport: h.transport,
          keystore: fakeKeystore(),
          storageDir: h.storageDir,
          allowWithoutKeystore: false,
          nowMs: h.nowMs,
        });
        const err = yield* Effect.flip(secondManager.connect(TARGET));
        assert.strictEqual(err.reason, "refused");
        assert.strictEqual(err.status, 403);
        assert.isFalse(yield* fs.exists(h.sessionFile));
        const snap = yield* secondManager.snapshot(TARGET.environmentId);
        assert.deepStrictEqual(snap.state, { phase: "refused", status: 403, reason: "forbidden" });

        const callsAfterRefusal = h.counts.pair;
        yield* TestClock.adjust(Duration.minutes(15));
        assert.strictEqual(h.counts.pair, callsAfterRefusal);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "edge case 8: missing lazurio-native-chat-pairing scope surfaces explicit needs-sign-in state",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness;
        h.settings.authTokenOutcome = "scope-not-granted";
        const manager = yield* make({
          auth: h.auth,
          transport: h.transport,
          keystore: fakeKeystore(),
          storageDir: h.storageDir,
          allowWithoutKeystore: false,
          nowMs: h.nowMs,
        });

        const err = yield* Effect.flip(manager.connect(TARGET));
        assert.strictEqual(err.reason, "scope-not-granted");
        assert.strictEqual(h.counts.pair, 0);
        const snap = yield* manager.snapshot(TARGET.environmentId);
        assert.deepStrictEqual(snap.state, { phase: "needs-sign-in", reason: "scope-not-granted" });

        // After person re-signs in with the optional scope granted, connect succeeds cleanly.
        h.settings.authTokenOutcome = "ok";
        const connected = yield* manager.connect(TARGET);
        assert.strictEqual(connected.credentialGeneration, 1);
        assert.strictEqual(connected.state.phase, "connected");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
