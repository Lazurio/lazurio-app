import { assert, describe, it } from "@effect/vitest";

import { messages } from "./messages.ts";
import { networkHelpOf } from "./networkSentences.ts";

describe("networkHelpOf", () => {
  const signedIn = {
    tailnetSource: "lazurio-auth" as const,
    account: "signed-in" as const,
    networksProblem: null,
    networksSkipped: [],
    tailnets: [],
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

  it("says what the strip's label stands for: a read under way, a list without a network", () => {
    const text = messages.en;
    assert.deepStrictEqual(networkHelpOf({ ...signedIn, tailnetSource: "built-in" }, text), {
      message: text.networkBarSteps.reading,
      detail: text.networkMissing,
    });
    // A list without a network: the Overview first, where the membership begins, then Try again.
    assert.deepStrictEqual(networkHelpOf(signedIn, text), {
      message: text.networkBarSteps.empty,
      detail: text.networkEmptyHelp,
    });
  });

  it("says the sign-in brings the person's own networks while the built-in one runs", () => {
    const text = messages.cs;
    const signedOut = { ...signedIn, tailnetSource: "built-in", account: "signed-out" } as const;
    const running = { tailnet: "example", state: "running", addresses: [] } as const;
    assert.strictEqual(
      networkHelpOf({ ...signedOut, tailnets: [running] }, text).message,
      text.networkBarSteps.ownNetworks,
    );
    assert.deepStrictEqual(networkHelpOf(signedOut, text), {
      message: text.page.networkTitle,
      detail: text.networkMissing,
    });
  });

  it("keeps the general help where the account plays no part", () => {
    const text = messages.en;
    assert.deepStrictEqual(networkHelpOf({ ...signedIn, tailnetSource: "policy" }, text), {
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
