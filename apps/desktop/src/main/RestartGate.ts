import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

// The app's restarts wait while a sign-out runs: a restart that a changed network list, a setting
// or macOS's permissions asked for would quit the app before the sign-out stopped Agent Desktop's
// channels and revoked its token at Lazurio Auth. They also wait, at most 2 minutes, while the app
// may register its device in a network by itself, a permission a restart would end (docs/adr/0011,
// point 6). Held requests become one restart once every hold ended, with every argument any of them
// asked for. Once the app quits, none runs.

type Restart = (args: ReadonlyArray<string>) => Effect.Effect<void>;

export interface RestartGate {
  // A restart with these arguments now, or once nothing holds the gate.
  readonly request: (args: ReadonlyArray<string>, restart: Restart) => Effect.Effect<void>;
  // Holds every restart until release; holds nest.
  readonly hold: Effect.Effect<void>;
  // Ends one hold, and runs the restart asked for meanwhile once none is left.
  readonly release: Effect.Effect<void>;
  // Whether something holds the gate now.
  readonly held: () => boolean;
  // The app quits: no restart runs any more, one that waits included. Called from Electron's events.
  readonly quit: () => void;
}

export const make = (): RestartGate => {
  let holds = 0;
  let quitting = false;
  let waiting: Option.Option<{ readonly args: ReadonlyArray<string>; readonly restart: Restart }> =
    Option.none();
  return {
    request: (args, restart) =>
      Effect.suspend(() => {
        if (quitting) return Effect.void;
        if (holds === 0) return restart(args);
        waiting = Option.some(
          Option.match(waiting, {
            onNone: () => ({ args, restart }),
            onSome: (held) => ({
              args: [...held.args, ...args.filter((arg) => !held.args.includes(arg))],
              restart: held.restart,
            }),
          }),
        );
        return Effect.logInfo(
          "a restart waits for the sign-out or the device's registration to end",
        );
      }),
    hold: Effect.sync(() => {
      holds += 1;
    }),
    release: Effect.suspend(() => {
      holds = Math.max(0, holds - 1);
      if (holds > 0 || quitting || Option.isNone(waiting)) return Effect.void;
      const { args, restart } = waiting.value;
      waiting = Option.none();
      return restart(args);
    }),
    held: () => holds > 0,
    quit: () => {
      quitting = true;
      waiting = Option.none();
    },
  };
};
