import { assert, describe, it } from "@effect/vitest";

import { paintDot } from "./trayDot.ts";

const pixel = (bitmap: Uint8Array, size: number, x: number, y: number) =>
  Array.from(bitmap.subarray((y * size + x) * 4, (y * size + x) * 4 + 4));

describe("the tray's dot while an agent works", () => {
  it.each([16, 24, 32])(
    "paints the label's attention colour in the lower right corner at %i px",
    (size) => {
      const bitmap = new Uint8Array(size * size * 4);
      paintDot(bitmap, size);
      const centre = Math.floor(size * 0.78);
      // Opaque #b54708 in BGRA at the dot's centre.
      assert.deepStrictEqual(pixel(bitmap, size, centre, centre), [0x08, 0x47, 0xb5, 0xff]);
      // The upper left of the icon stays as it was.
      assert.deepStrictEqual(pixel(bitmap, size, 1, 1), [0, 0, 0, 0]);
      assert.deepStrictEqual(pixel(bitmap, size, Math.floor(size / 2) - 2, 1), [0, 0, 0, 0]);
    },
  );

  it("rings the dot in white, so it shows on a dark taskbar", () => {
    const size = 32;
    const bitmap = new Uint8Array(size * size * 4);
    paintDot(bitmap, size);
    // Straight up from the centre, on the ring: 0.22 × 32 = 7 px out, the ring 2 px wide.
    const centre = Math.floor(size * 0.78);
    const [blue, green, red, alpha] = pixel(bitmap, size, centre, centre - 6);
    assert.isAbove(alpha ?? 0, 200);
    assert.isAbove(Math.min(blue ?? 0, green ?? 0, red ?? 0), 200);
  });

  it("blends over what is there, keeping the icon opaque under an opaque dot", () => {
    const size = 16;
    const bitmap = new Uint8Array(size * size * 4).fill(0xff);
    paintDot(bitmap, size);
    for (let at = 3; at < bitmap.length; at += 4) assert.strictEqual(bitmap[at], 0xff);
  });
});
