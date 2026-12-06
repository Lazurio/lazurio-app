import { assert, describe, it } from "@effect/vitest";

import { followState } from "./followState.ts";

// A main process whose answer to the window's question comes when the test says.
const mainProcess = () => {
  const listeners = new Set<(state: string) => void>();
  const answer = Promise.withResolvers<string>();
  return {
    subscribe: (listener: (state: string) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    current: () => answer.promise,
    push: (state: string) => {
      for (const listener of listeners) listener(state);
    },
    answer: (state: string) => answer.resolve(state),
    listeners,
  };
};

describe("followState", () => {
  it("takes the answer when no change came before it", async () => {
    const main = mainProcess();
    const seen: Array<string> = [];
    followState(main.subscribe, main.current, (state) => seen.push(state));
    main.answer("idle");
    await main.current();
    assert.deepStrictEqual(seen, ["idle"]);
  });

  it("keeps a change that came before the late answer, which is older", async () => {
    const main = mainProcess();
    const seen: Array<string> = [];
    followState(main.subscribe, main.current, (state) => seen.push(state));
    main.push("agent works");
    main.answer("idle");
    await main.current();
    assert.deepStrictEqual(seen, ["agent works"]);
    main.push("idle again");
    assert.deepStrictEqual(seen, ["agent works", "idle again"]);
  });

  it("stops following when the window stops", () => {
    const main = mainProcess();
    const stop = followState(main.subscribe, main.current, () => undefined);
    assert.strictEqual(main.listeners.size, 1);
    stop();
    assert.strictEqual(main.listeners.size, 0);
  });
});
