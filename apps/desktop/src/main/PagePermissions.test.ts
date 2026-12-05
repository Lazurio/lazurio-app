import { assert, describe, it } from "@effect/vitest";

import { asksForMicrophone } from "./PagePermissions.ts";

describe("asksForMicrophone", () => {
  it("is a request for media with audio, alone or with video", () => {
    assert.isTrue(asksForMicrophone("media", { mediaTypes: ["audio"] }));
    assert.isTrue(asksForMicrophone("media", { mediaTypes: ["video", "audio"] }));
  });

  it("is no request for the camera alone, nor for anything else", () => {
    assert.isFalse(asksForMicrophone("media", { mediaTypes: ["video"] }));
    assert.isFalse(asksForMicrophone("media", {}));
    assert.isFalse(asksForMicrophone("media", { mediaTypes: "audio" }));
    assert.isFalse(asksForMicrophone("notifications", { mediaTypes: ["audio"] }));
  });
});
