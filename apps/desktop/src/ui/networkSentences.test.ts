import { assert, describe, it } from "@effect/vitest";

import { messages } from "./messages.ts";
import { networkHelpOf } from "./networkSentences.ts";

describe("networkHelpOf", () => {
  const signedIn = {
    account: "signed-in" as const,
    networksProblem: null,
    networksSkipped: [],
  };

  it("explains a read not taken, while the saved networks stay in use", () => {
    for (const text of [messages.cs, messages.en]) {
      const help = networkHelpOf(
        {
          ...signedIn,
          networksProblem: { code: "inconsistent", status: 503, tailnets: [] },
        },
        text,
      );
      assert.include(help.message, text.networkBarSteps.notReadBecause.inconsistent);
      assert.strictEqual(help.detail, text.networkNotReadHelp);
      assert.notInclude(help.detail, text.networkMissing);
    }
  });

  it("names a network left out, while the person's other networks are in use", () => {
    for (const text of [messages.cs, messages.en]) {
      const help = networkHelpOf({ ...signedIn, networksSkipped: ["zoneless"] }, text);
      assert.include(help.message, "zoneless");
      assert.strictEqual(help.detail, text.networkSkippedHelp);
    }
  });

  it("keeps the general help when the Organization's network is not set up", () => {
    const text = messages.en;
    assert.deepStrictEqual(networkHelpOf(signedIn, text), {
      message: text.page.networkTitle,
      detail: text.networkMissing,
    });
    assert.deepStrictEqual(
      networkHelpOf({ ...signedIn, account: "signed-out", networksSkipped: ["zoneless"] }, text)
        .detail,
      text.networkMissing,
    );
  });
});
