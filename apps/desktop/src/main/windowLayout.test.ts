import { assert, describe, it } from "@effect/vitest";

import {
  LOCAL_COLUMN_WIDTH,
  STATUS_FULL_BELOW_WIDTH,
  STRIP_HEIGHT,
  windowLayout,
} from "./windowLayout.ts";

describe("windowLayout", () => {
  it("shows the status panel as a 360 px side column at or above 640 px", () => {
    const atThreshold = windowLayout({
      width: STATUS_FULL_BELOW_WIDTH,
      height: 760,
      hasPage: true,
      statusShown: true,
      labelShown: false,
      bubbleHeight: 0,
    });
    assert.isFalse(atThreshold.statusFullWidth);
    assert.strictEqual(atThreshold.column, LOCAL_COLUMN_WIDTH);
    assert.strictEqual(atThreshold.pageWidth, STATUS_FULL_BELOW_WIDTH - LOCAL_COLUMN_WIDTH);
    assert.isTrue(atThreshold.localVisible);
    assert.isTrue(atThreshold.stripVisible);
    assert.isTrue(atThreshold.pageVisible);
    assert.deepStrictEqual(atThreshold.localBounds, {
      x: 0,
      y: 0,
      width: LOCAL_COLUMN_WIDTH,
      height: 760,
    });
    assert.deepStrictEqual(atThreshold.stripBounds, {
      x: LOCAL_COLUMN_WIDTH,
      y: 0,
      width: 280,
      height: STRIP_HEIGHT,
    });
    assert.deepStrictEqual(atThreshold.pageBounds, {
      x: LOCAL_COLUMN_WIDTH,
      y: STRIP_HEIGHT,
      width: 280,
      height: 720,
    });
  });

  it("expands the status panel to full width and hides the strip and page below 640 px", () => {
    for (const width of [390, STATUS_FULL_BELOW_WIDTH - 1]) {
      const laid = windowLayout({
        width,
        height: 760,
        hasPage: true,
        statusShown: true,
        labelShown: true,
        bubbleHeight: 200,
      });
      assert.isTrue(laid.statusFullWidth);
      assert.strictEqual(laid.column, width);
      assert.strictEqual(laid.pageWidth, 0);
      assert.isTrue(laid.localVisible);
      assert.isFalse(laid.stripVisible);
      assert.isFalse(laid.pageVisible);
      assert.deepStrictEqual(laid.localBounds, { x: 0, y: 0, width, height: 760 });
      assert.deepStrictEqual(laid.stripBounds, { x: width, y: 0, width: 0, height: 0 });
    }
  });

  it("gives the full width back to the strip and page when the status panel is closed", () => {
    const laid = windowLayout({
      width: 390,
      height: 760,
      hasPage: true,
      statusShown: false,
      labelShown: true,
      bubbleHeight: 0,
    });
    assert.isFalse(laid.statusFullWidth);
    assert.strictEqual(laid.column, 0);
    assert.strictEqual(laid.pageWidth, 390);
    assert.isFalse(laid.localVisible);
    assert.isTrue(laid.stripVisible);
    assert.isTrue(laid.pageVisible);
    assert.deepStrictEqual(laid.stripBounds, { x: 0, y: 0, width: 390, height: STRIP_HEIGHT });
    assert.deepStrictEqual(laid.pageBounds, {
      x: 0,
      y: STRIP_HEIGHT,
      width: 390,
      height: 720,
    });
  });

  it("keeps the strip over the full window without a remote page when a label is shown", () => {
    const laid = windowLayout({
      width: 500,
      height: 700,
      hasPage: false,
      statusShown: false,
      labelShown: true,
      bubbleHeight: 120,
    });
    assert.isFalse(laid.statusFullWidth);
    assert.isTrue(laid.localVisible);
    assert.isTrue(laid.stripVisible);
    assert.isFalse(laid.pageVisible);
    assert.deepStrictEqual(laid.stripBounds, { x: 0, y: 0, width: 500, height: 160 });
    assert.deepStrictEqual(laid.localBounds, {
      x: 0,
      y: STRIP_HEIGHT,
      width: 500,
      height: 660,
    });
  });
});
