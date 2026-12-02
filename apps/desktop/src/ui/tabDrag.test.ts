import { assert, describe, it } from "@effect/vitest";

import { clampedOffset, dropIndex, edgeScroll, reordered, stepAside } from "./tabDrag.ts";

// Three tabs 100 px wide with a gap of 2 px.
const slots = [
  { left: 0, width: 100 },
  { left: 102, width: 100 },
  { left: 204, width: 100 },
];

describe("a tab dragged along the strip", () => {
  it("stays between the first tab's left edge and the last tab's right edge", () => {
    assert.strictEqual(clampedOffset(slots, 0, -50), 0);
    assert.strictEqual(clampedOffset(slots, 0, 500), 204);
    assert.strictEqual(clampedOffset(slots, 1, -500), -102);
    assert.strictEqual(clampedOffset(slots, 1, 30), 30);
    assert.strictEqual(clampedOffset([], 0, 30), 0);
  });

  it("drops after every tab whose middle its own middle passed", () => {
    assert.strictEqual(dropIndex(slots, 0, 0), 0);
    // Its middle at 100, short of the second tab's middle at 152.
    assert.strictEqual(dropIndex(slots, 0, 50), 0);
    assert.strictEqual(dropIndex(slots, 0, 103), 1);
    assert.strictEqual(dropIndex(slots, 0, 204), 2);
    assert.strictEqual(dropIndex(slots, 2, -103), 1);
    assert.strictEqual(dropIndex(slots, 2, -204), 0);
    assert.strictEqual(dropIndex(slots, 7, 0), 7);
  });

  it("moves the tabs it passes by its width and the gap, towards its old place", () => {
    // The first tab dragged to the end: the other two step left.
    assert.deepStrictEqual(
      [1, 2].map((index) => stepAside(index, 0, 2, 102)),
      [-102, -102],
    );
    // The last tab dragged to the middle: only the middle one steps right.
    assert.deepStrictEqual(
      [0, 1].map((index) => stepAside(index, 2, 1, 102)),
      [0, 102],
    );
    assert.strictEqual(stepAside(1, 1, 1, 102), 0);
  });

  it("gives the new order of the tabs", () => {
    assert.deepStrictEqual(reordered(["a", "b", "c"], 0, 2), ["b", "c", "a"]);
    assert.deepStrictEqual(reordered(["a", "b", "c"], 2, 0), ["c", "a", "b"]);
    assert.deepStrictEqual(reordered(["a", "b", "c"], 1, 1), ["a", "b", "c"]);
    assert.deepStrictEqual(reordered(["a", "b", "c"], 5, 0), ["a", "b", "c"]);
  });

  it("scrolls the strip at its edges, faster nearer the edge and past it, and not between", () => {
    // A strip from 100 to 500 with edges of 32 px and at most 14 px a frame.
    const scroll = (x: number) => edgeScroll(x, 100, 500, 32, 14);
    assert.strictEqual(scroll(300), 0);
    assert.strictEqual(scroll(132), 0);
    assert.strictEqual(scroll(468), 0);
    assert.strictEqual(scroll(116), -7);
    assert.strictEqual(scroll(484), 7);
    assert.strictEqual(scroll(100), -14);
    assert.strictEqual(scroll(20), -14);
    assert.strictEqual(scroll(900), 14);
  });
});
