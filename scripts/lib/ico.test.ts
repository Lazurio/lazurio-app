// @effect-diagnostics-next-line nodeBuiltinImport:off - The test reads the app's icon on disk.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test resolves the app's icon on disk.
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { decodePng, encodePng, ICO_SIZES, IconSourceError, pngToIco, resize } from "./ico.ts";

const solid = (size: number, rgba: readonly [number, number, number, number]) => ({
  width: size,
  height: size,
  pixels: Uint8Array.from({ length: size * size * 4 }, (_, at) => rgba[at % 4] ?? 0),
});

describe("the helpers' .ico from the app's icon", () => {
  it("reads back the PNG it writes", () => {
    const image = {
      width: 3,
      height: 2,
      pixels: Uint8Array.from({ length: 24 }, (_, at) => (at * 37) % 256),
    };
    assert.deepStrictEqual(decodePng(encodePng(image)), image);
  });

  it("averages a solid colour to the same colour at every size", () => {
    const image = resize(solid(100, [10, 120, 230, 255]), 16);
    assert.strictEqual(image.width, 16);
    assert.deepStrictEqual(Array.from(image.pixels.subarray(0, 4)), [10, 120, 230, 255]);
    assert.deepStrictEqual(Array.from(image.pixels.subarray(-4)), [10, 120, 230, 255]);
  });

  it("gives a transparent edge no dark fringe", () => {
    // Half a pixel transparent black, half opaque red: red at half its alpha, not dark red.
    const source = {
      width: 2,
      height: 1,
      pixels: Uint8Array.of(0, 0, 0, 0, 200, 0, 0, 255),
    };
    const image = resize(source, 1);
    assert.deepStrictEqual(Array.from(image.pixels), [200, 0, 0, 128]);
  });

  it("refuses an icon that is not an 8-bit RGBA PNG", () => {
    assert.throws(() => decodePng(Uint8Array.of(1, 2, 3)), IconSourceError);
  });

  it("holds the app's icon at every size Windows asks for, each a PNG", () => {
    const icon = NodeFS.readFileSync(
      NodePath.resolve(import.meta.dirname, "..", "..", "apps", "desktop", "build", "icon.png"),
    );
    const ico = Buffer.from(pngToIco(icon));
    assert.deepStrictEqual([ico.readUInt16LE(0), ico.readUInt16LE(2)], [0, 1]);
    assert.strictEqual(ico.readUInt16LE(4), ICO_SIZES.length);
    ICO_SIZES.forEach((size, index) => {
      const at = 6 + 16 * index;
      assert.strictEqual(ico.readUInt8(at), size >= 256 ? 0 : size);
      const entry = ico.subarray(
        ico.readUInt32LE(at + 12),
        ico.readUInt32LE(at + 12) + ico.readUInt32LE(at + 8),
      );
      const image = decodePng(entry);
      assert.deepStrictEqual([image.width, image.height], [size, size]);
    });
    // The icon's corner stays transparent, its centre is not.
    const small = decodePng(
      ico.subarray(ico.readUInt32LE(18), ico.readUInt32LE(18) + ico.readUInt32LE(14)),
    );
    assert.strictEqual(small.pixels[3], 0);
    assert.isAbove(small.pixels[(8 * 16 + 8) * 4 + 3] ?? 0, 200);
  });
});
