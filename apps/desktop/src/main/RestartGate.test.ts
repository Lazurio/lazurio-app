import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { make } from "./RestartGate.ts";

const recording = () => {
  const ran: Array<ReadonlyArray<string>> = [];
  return {
    ran,
    restart: (args: ReadonlyArray<string>) => Effect.sync(() => void ran.push(args)),
  };
};

describe("RestartGate", () => {
  it.effect("restarts at once while nothing holds it", () =>
    Effect.gen(function* () {
      const gate = make();
      const { ran, restart } = recording();
      yield* gate.request(["--directory"], restart);
      assert.deepStrictEqual(ran, [["--directory"]]);
    }),
  );

  it.effect("holds restarts during a sign-out and runs one after it, with every argument", () =>
    Effect.gen(function* () {
      const gate = make();
      const { ran, restart } = recording();
      yield* gate.hold;
      // macOS's permissions asked for a restart that shows Agent Desktop, then the sign-out's own.
      yield* gate.request(["app", "--show-agent-desktop"], restart);
      yield* gate.request(["app"], restart);
      assert.deepStrictEqual(ran, []);
      yield* gate.release;
      assert.deepStrictEqual(ran, [["app", "--show-agent-desktop"]]);
      // Nothing waits any more.
      yield* gate.release;
      assert.lengthOf(ran, 1);
    }),
  );

  it.effect("keeps the window's argument when it comes after another restart", () =>
    Effect.gen(function* () {
      const gate = make();
      const { ran, restart } = recording();
      yield* gate.hold;
      yield* gate.request(["app"], restart);
      yield* gate.request(["app", "--show-agent-desktop"], restart);
      yield* gate.release;
      assert.deepStrictEqual(ran, [["app", "--show-agent-desktop"]]);
    }),
  );

  it.effect("starts nothing again once the app quits, during a sign-out or after it", () =>
    Effect.gen(function* () {
      const gate = make();
      const { ran, restart } = recording();
      yield* gate.hold;
      yield* gate.request(["app"], restart);
      gate.quit();
      yield* gate.release;
      yield* gate.request(["app"], restart);
      assert.deepStrictEqual(ran, []);
    }),
  );

  it.effect("waits for every hold to end", () =>
    Effect.gen(function* () {
      const gate = make();
      const { ran, restart } = recording();
      assert.isFalse(gate.held());
      yield* gate.hold;
      yield* gate.hold;
      yield* gate.request(["app"], restart);
      yield* gate.release;
      assert.deepStrictEqual(ran, []);
      // An update that installs by itself asks this before it closes the app.
      assert.isTrue(gate.held());
      yield* gate.release;
      assert.isFalse(gate.held());
      assert.deepStrictEqual(ran, [["app"]]);
    }),
  );
});
