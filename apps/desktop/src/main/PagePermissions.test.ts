import { assert, describe, it } from "@effect/vitest";

import { asksForMicrophone, noteMicrophone } from "./PagePermissions.ts";

describe("PagePermissions.asksForMicrophone", () => {
  it("is about the microphone only for media with audio", () => {
    assert.isTrue(asksForMicrophone("media", { mediaTypes: ["audio"] }));
    assert.isTrue(asksForMicrophone("media", { mediaTypes: ["video", "audio"] }));
    assert.isFalse(asksForMicrophone("media", { mediaTypes: ["video"] }));
    assert.isFalse(asksForMicrophone("media", {}));
    assert.isFalse(asksForMicrophone("notifications", { mediaTypes: ["audio"] }));
    assert.isFalse(asksForMicrophone("geolocation", {}));
  });
});

describe("PagePermissions.noteMicrophone", () => {
  it("tells each tab once in a run", () => {
    const first = noteMicrophone(new Set(), 1);
    assert.isTrue(first.show);
    const again = noteMicrophone(first.noted, 1);
    assert.isFalse(again.show);
    assert.strictEqual(again.noted, first.noted);
    const other = noteMicrophone(again.noted, 2);
    assert.isTrue(other.show);
    assert.deepStrictEqual([...other.noted].sort(), [1, 2]);
  });
});
