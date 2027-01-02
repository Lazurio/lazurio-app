import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { loadsAgain, make, type NetworkReturn } from "./NetworkReturn.ts";

const FIRST = "https://dashboard.lazurio.ai/";
const failure = { code: -106, address: FIRST, firstAddress: FIRST, shownBefore: false };

describe("NetworkReturn.loadsAgain", () => {
  it.each([-7, -21, -102, -105, -106, -109, -118, -130, -137, -331])(
    "repeats the first page the network did not carry (%i)",
    (code) => {
      assert.isTrue(loadsAgain({ ...failure, code }));
    },
  );

  it.each([
    { what: "a server that closed the connection without an answer", code: -324 },
    { what: "a server that reset the connection", code: -101 },
    { what: "a certificate that is not valid", code: -202 },
    { what: "too many redirects", code: -310 },
    { what: "a page the app refused", code: -20 },
    { what: "an answer with an error status", code: -379 },
  ])("leaves $what to the person", ({ code }) => {
    assert.isFalse(loadsAgain({ ...failure, code }));
  });

  it.each([
    "https://auth.lazurio.ai/realms/workspace/protocol/openid-connect/auth?client_id=a&state=b",
    "https://dashboard.lazurio.ai/oauth2/callback?code=once&state=b",
    "https://dashboard.lazurio.ai/?code=once",
    "https://github.com/login",
    "https://launchpad.ada.example-org.lazurio.io/",
    "about:blank",
  ])("never repeats an address the first page led to: %s", (address) => {
    assert.isFalse(loadsAgain({ ...failure, address }));
  });

  it("never repeats a sign-in or an address with a code set as the first page", () => {
    for (const address of [
      "https://auth.lazurio.ai/realms/workspace/account",
      "https://dashboard.lazurio.ai/oauth2/callback?code=once",
    ]) {
      assert.isFalse(loadsAgain({ ...failure, address, firstAddress: address }));
    }
  });

  it("leaves a page that replaced a shown one, such as a form's answer, to the person", () => {
    assert.isFalse(loadsAgain({ ...failure, shownBefore: true }));
  });
});

// A page whose host is away until `backAt` seconds, as MainWindow loads it: each attempt fails or
// shows, and a failure asks for the next one.
const page = Effect.fn(function* (backAt: number) {
  const seconds = Effect.map(Clock.currentTimeMillis, (now) => now / 1000);
  const attempts: Array<number> = [];
  const state = { online: true, shownAt: -1 };
  const returns: NetworkReturn = yield* make({
    online: () => state.online,
    load: Effect.gen(function* () {
      const now = yield* seconds;
      attempts.push(now);
      if (now < backAt) return returns.failed();
      state.shownAt = now;
      returns.over();
    }),
  });
  returns.failed();
  return { attempts, state, returns };
});

const hours = (count: number) => Duration.toSeconds(Duration.hours(count));

describe("NetworkReturn", () => {
  it.effect.each([
    { outage: 5, shownAt: 5, attempts: 1 },
    { outage: 60, shownAt: 75, attempts: 4 },
    { outage: 3600, shownAt: 3615, attempts: 63 },
  ])(
    "shows the page after $outage s without a sign from the system, in $attempts attempts",
    ({ outage, shownAt, attempts }) =>
      Effect.gen(function* () {
        const { attempts: made, state } = yield* page(outage);
        yield* TestClock.adjust(Duration.seconds(outage + 60));
        assert.strictEqual(state.shownAt, shownAt);
        assert.lengthOf(made, attempts);
        // Shown, it never loads by itself again.
        yield* TestClock.adjust("2 hours");
        assert.lengthOf(made, attempts);
      }),
  );

  it.effect("loads the page within a second of the network's return, also after an hour", () =>
    Effect.gen(function* () {
      const { state } = yield* page(3600);
      state.online = false;
      yield* TestClock.adjust("1 hour");
      // The clock's last attempt was at 3555 s, the next one would be at 3615 s.
      state.online = true;
      yield* TestClock.adjust("1 second");
      assert.strictEqual(state.shownAt, 3601);
    }),
  );

  it.effect("loads the page when the computer wakes, and soon again when it was too early", () =>
    Effect.gen(function* () {
      const { attempts, state, returns } = yield* page(1008);
      yield* TestClock.adjust("1000 seconds");
      const before = attempts.length;
      returns.woke();
      yield* TestClock.adjust("20 seconds");
      assert.deepStrictEqual(attempts.slice(before), [1001, 1006, 1016]);
      assert.strictEqual(state.shownAt, 1016);
    }),
  );

  it.effect("never loads within 5 seconds of a failure, however often the network returns", () =>
    Effect.gen(function* () {
      const { attempts, state, returns } = yield* page(hours(1));
      for (let second = 0; second < 60; second++) {
        state.online = !state.online;
        returns.woke();
        yield* TestClock.adjust("1 second");
      }
      assert.deepStrictEqual(
        attempts,
        Array.from({ length: 12 }, (_, index) => 5 * (index + 1)),
      );
    }),
  );

  it.effect(
    "ends its attempts by the clock after 12 hours, not those of the network's return",
    () =>
      Effect.gen(function* () {
        const { attempts, state } = yield* page(hours(48));
        yield* TestClock.adjust("12 hours");
        const made = attempts.length;
        assert.isAtMost(made, 12 * 60 + 5);
        yield* TestClock.adjust("36 hours");
        assert.lengthOf(attempts, made);
        state.online = false;
        yield* TestClock.adjust("2 seconds");
        state.online = true;
        yield* TestClock.adjust("1 second");
        assert.strictEqual(state.shownAt, hours(48) + 3);
      }),
  );

  it.effect(
    "stops once something else took the page's place, and starts anew after a failure",
    () =>
      Effect.gen(function* () {
        const { attempts, returns } = yield* page(hours(1));
        yield* TestClock.adjust("16 seconds");
        assert.deepStrictEqual(attempts, [5, 15]);
        returns.over();
        yield* TestClock.adjust("10 minutes");
        assert.lengthOf(attempts, 2);
        returns.failed();
        yield* TestClock.adjust("15 seconds");
        assert.deepStrictEqual(attempts.slice(2), [621, 631]);
      }),
  );
});
