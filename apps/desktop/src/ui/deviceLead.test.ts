import { assert, describe, it } from "@effect/vitest";

import { messages } from "./messages.ts";

describe("Agent Desktop's text beside the switch", () => {
  it("says in both languages that the agent works with whatever window is on top", () => {
    assert.include(
      messages.cs.device.computerLead,
      "Agent pracuje s tím, co je na obrazovce, i s okny, která jsou zrovna navrchu. Co vidět nemá, předem zavřete.",
    );
    assert.include(
      messages.en.device.computerLead,
      "The agent works with what is on the screen, including whatever window is on top. Close what it should not see first.",
    );
  });
});
