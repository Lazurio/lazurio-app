import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

// The app's restarts wait while a sign-out runs: a restart that a changed network list, a setting
// or macOS's permissions asked for would quit the app before the sign-out stopped Agent Desktop's
// channels and revoked its token at Lazurio Auth. Held requests run once the sign-out ended, and
// only the first of them, so its arguments stay: one restart for all; none once the app quits.

export interface RestartGate {
  // A restart now, or once nothing holds the gate.
  readonly request: (restart: Effect.Effect<void>) => Effect.Effect<void>;
  // Holds every restart until release; holds nest.
  readonly hold: Effect.Effect<void>;
  // Ends one hold, and runs the restart asked for meanwhile once none is left.
  readonly release: Effect.Effect<void>;
  // Forgets a restart that waits: the person quit, so nothing starts again.
  readonly drop: Effect.Effect<void>;
}

export const make = (): RestartGate => {
  let holds = 0;
  let waiting: Option.Option<Effect.Effect<void>> = Option.none();
  return {
    request: (restart) =>
      Effect.suspend(() => {
        if (holds === 0) return restart;
        if (Option.isNone(waiting)) waiting = Option.some(restart);
        return Effect.logInfo("a restart waits for the sign-out to end");
      }),
    hold: Effect.sync(() => {
      holds += 1;
    }),
    release: Effect.suspend(() => {
      holds = Math.max(0, holds - 1);
      if (holds > 0 || Option.isNone(waiting)) return Effect.void;
      const restart = waiting.value;
      waiting = Option.none();
      return restart;
    }),
    drop: Effect.sync(() => {
      waiting = Option.none();
    }),
  };
};
