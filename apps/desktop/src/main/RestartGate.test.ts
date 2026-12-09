import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { make } from "./RestartGate.ts";

const recording = () => {
  const ran: Array<string> = [];
  return { ran, restart: (name: string) => Effect.sync(() => void ran.push(name)) };
};

describe("RestartGate", () => {
  it.effect("restarts at once while nothing holds it", () =>
    Effect.gen(function* () {
      const gate = make();
      const { ran, restart } = recording();
      yield* gate.request(restart("directory"));
      assert.deepStrictEqual(ran, ["directory"]);
    }),
  );

  it.effect("holds a restart during a sign-out and runs only the first one after it", () =>
    Effect.gen(function* () {
      const gate = make();
      const { ran, restart } = recording();
      yield* gate.hold;
      // macOS's permissions asked for a restart that shows Agent Desktop, then the sign-out's own:
      // the first keeps its arguments.
      yield* gate.request(restart("permissions"));
      yield* gate.request(restart("sign-out"));
      assert.deepStrictEqual(ran, []);
      yield* gate.release;
      assert.deepStrictEqual(ran, ["permissions"]);
      // Nothing waits any more.
      yield* gate.release;
      assert.deepStrictEqual(ran, ["permissions"]);
    }),
  );

  it.effect("starts nothing again once the person quit during the sign-out", () =>
    Effect.gen(function* () {
      const gate = make();
      const { ran, restart } = recording();
      yield* gate.hold;
      yield* gate.request(restart("directory"));
      yield* gate.drop;
      yield* gate.release;
      assert.deepStrictEqual(ran, []);
    }),
  );

  it.effect("waits for every hold to end", () =>
    Effect.gen(function* () {
      const gate = make();
      const { ran, restart } = recording();
      yield* gate.hold;
      yield* gate.hold;
      yield* gate.request(restart("setting"));
      yield* gate.release;
      assert.deepStrictEqual(ran, []);
      yield* gate.release;
      assert.deepStrictEqual(ran, ["setting"]);
    }),
  );
});
