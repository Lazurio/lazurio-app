import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { deviceCodeOf } from "./DeviceCode.ts";

const code = (nodeKey: string) => Option.getOrUndefined(deviceCodeOf(nodeKey));

describe("deviceCodeOf", () => {
  it("makes the same code as the page where an Admin approves the device", () => {
    // The shared example of both sides: a key of 32 bytes 0x01.
    assert.strictEqual(code(`nodekey:${"01".repeat(32)}`), "59BH-A1AX");
  });

  it("makes another code from another key", () => {
    assert.notStrictEqual(code(`nodekey:${"02".repeat(32)}`), "59BH-A1AX");
    assert.match(
      code(`nodekey:${"ff".repeat(32)}`) ?? "",
      /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/u,
    );
  });

  it("makes none from anything but a node key", () => {
    for (const wrong of [
      "",
      `nodekey:${"01".repeat(31)}`,
      `nodekey:${"01".repeat(33)}`,
      `NODEKEY:${"01".repeat(32)}`,
      `nodekey:${"0A".repeat(32)}`,
      `mkey:${"01".repeat(32)}`,
      `nodekey:${"01".repeat(32)}\n`,
    ]) {
      assert.isUndefined(code(wrong), wrong);
    }
  });
});
