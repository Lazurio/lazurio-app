import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";

import { isSignInHost } from "./Navigation.ts";

// A tab's first page that failed for want of a network (a start before the Wi-Fi is up, a computer
// that woke up without one) loads again by itself once the network is back. The reason and Retry
// stay in the page's place until the page shows. A page of a tailnet has its own wait (MainWindow).

// Chromium's errors for an address it could not reach at all (net_error_list.h): refused, timed out,
// not found, disconnected, suspended, no way to it or to its proxy. A server's own answer is never
// among them, nor is a connection it closed or a certificate it showed.
const NO_NETWORK: ReadonlySet<number> = new Set([
  -7, -21, -102, -104, -105, -106, -109, -111, -118, -130, -137, -331,
]);

// Whether a failed load may repeat by itself: only the window's first page, at its own address and
// in a tab that has shown nothing yet. An address the first page led to (a sign-in, a callback with
// its one-time code) never repeats, and a form is never sent again.
export const loadsAgain = (failure: {
  readonly code: number;
  readonly address: string;
  readonly firstAddress: string;
  readonly shownBefore: boolean;
}): boolean => {
  if (failure.shownBefore || !NO_NETWORK.has(failure.code)) return false;
  const url = URL.parse(failure.address);
  return (
    url !== null &&
    url.href === URL.parse(failure.firstAddress)?.href &&
    // Only a development build can set such a first page: a sign-in, or one that carries a code.
    !isSignInHost(url.hostname) &&
    url.search === ""
  );
};

// The pause before each next attempt: 5 seconds, twice as long each time, a minute at most. None is
// shorter: a page never waits for a second hand-over of the app's sign-in within 5 seconds after
// one that failed (WindowSignIn.HANDOVER_WITHIN), and would show Lazurio Auth's sign-in instead.
const PAUSE_FIRST = 5;
const PAUSE_LAST = 60;
// Attempts by the clock end after this long; the network's return or the computer's still starts them.
const CLOCK_FOR = Duration.toSeconds(Duration.hours(12));

export interface NetworkReturn {
  // The page failed for want of a network: it loads again.
  readonly failed: () => void;
  // The page showed, or something else took its place: it no longer does.
  readonly over: () => void;
  // The computer woke up.
  readonly woke: () => void;
}

// One attempt at a time. While a page waits, the system's own view of the network is read every
// second, so its return loads the page at once.
export const make = Effect.fn("NetworkReturn.make")(function* (options: {
  // One attempt, which ends once the page has shown or failed.
  readonly load: Effect.Effect<void>;
  readonly online: () => boolean;
}) {
  const scope = yield* Scope.Scope;
  const fork = Effect.runForkWith(yield* Effect.context<never>());
  const page = {
    waits: false,
    // The network or the computer came back since the last attempt began.
    back: false,
    // Seconds since the last failure.
    paused: 0,
  };
  let runs = false;
  const attempts = Effect.gen(function* () {
    let pause = PAUSE_FIRST;
    let byClock = 0;
    let online = options.online();
    while (page.waits) {
      yield* Effect.sleep("1 second");
      page.paused += 1;
      byClock += 1;
      const now = options.online();
      if (now && !online) page.back = true;
      online = now;
      if (!page.waits || page.paused < PAUSE_FIRST) continue;
      if (page.back) {
        // A network that just came back may need a few more attempts, soon again.
        pause = PAUSE_FIRST;
        byClock = 0;
      } else if (page.paused < pause || byClock > CLOCK_FOR) continue;
      else pause = Math.min(pause * 2, PAUSE_LAST);
      page.back = false;
      page.paused = 0;
      yield* options.load;
    }
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        runs = false;
      }),
    ),
  );
  return {
    failed: () => {
      page.waits = true;
      page.paused = 0;
      if (runs) return;
      runs = true;
      page.back = false;
      fork(attempts.pipe(Effect.forkIn(scope)));
    },
    over: () => {
      page.waits = false;
    },
    woke: () => {
      page.back = true;
    },
  } satisfies NetworkReturn;
});
