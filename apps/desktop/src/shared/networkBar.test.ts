import { assert, describe, it } from "@effect/vitest";

import { networkBarSentence, networkBarShown, networkBarStep, offersSignIn } from "./networkBar.ts";

describe("what the main window says without the Organization's network", () => {
  it("offers the account's sign-in at a first start, and again when the session lacks the scope", () => {
    const first = networkBarStep({
      tailnetSource: "built-in",
      account: "signed-out",
      networksProblem: null,
      networksSkipped: [],
    });
    assert.strictEqual(first, "sign-in");
    assert.isTrue(offersSignIn(first));
    assert.strictEqual(
      networkBarStep({
        tailnetSource: "built-in",
        account: "needs-sign-in",
        networksProblem: null,
        networksSkipped: [],
      }),
      "sign-in-again",
    );
  });

  it("says the read is under way, or failed with a sign-in to try again", () => {
    const reading = networkBarStep({
      tailnetSource: "built-in",
      account: "signed-in",
      networksProblem: null,
      networksSkipped: [],
    });
    assert.strictEqual(reading, "reading");
    assert.isFalse(offersSignIn(reading));
    assert.strictEqual(
      networkBarStep({
        tailnetSource: "built-in",
        account: "signed-in",
        networksProblem: { code: "unavailable", status: 503, tailnets: [] },
        networksSkipped: [],
      }),
      "not-read",
    );
  });

  it("says an account's list names no network, and leaves IT's policy and a setting to help", () => {
    const empty = networkBarStep({
      tailnetSource: "lazurio-auth",
      account: "signed-in",
      networksProblem: null,
      networksSkipped: [],
    });
    assert.strictEqual(empty, "empty");
    // Once the Admin added the person, a sign-in reads the list again.
    assert.isTrue(offersSignIn(empty));
    for (const tailnetSource of ["policy", "user-setting", "development"] as const) {
      assert.strictEqual(
        networkBarStep({
          tailnetSource,
          account: "signed-out",
          networksProblem: null,
          networksSkipped: [],
        }),
        "help",
      );
    }
  });

  it("lets a saved empty list recover: signed out, a session without the scope, a failed read", () => {
    const saved = { tailnetSource: "lazurio-auth" } as const;
    assert.strictEqual(
      networkBarStep({
        ...saved,
        account: "signed-out",
        networksProblem: null,
        networksSkipped: [],
      }),
      "sign-in",
    );
    assert.strictEqual(
      networkBarStep({
        ...saved,
        account: "needs-sign-in",
        networksProblem: null,
        networksSkipped: [],
      }),
      "sign-in-again",
    );
    assert.strictEqual(
      networkBarStep({
        ...saved,
        account: "signed-in",
        networksProblem: { code: "unavailable", status: 503, tailnets: [] },
        networksSkipped: [],
      }),
      "not-read",
    );
  });

  it("says the network is not set up only when the app joins none, never over a joined one", () => {
    // No network at all (a stable Windows build with only the built-in list): not set up.
    assert.strictEqual(networkBarSentence("sign-in", false), "not-set-up");
    // Lazurio Example joined (a Mac, a nightly): the sign-in brings the person's own networks.
    assert.strictEqual(networkBarSentence("sign-in", true), "own-networks");
    assert.strictEqual(networkBarSentence("sign-in-again", true), "own-networks");
    assert.strictEqual(networkBarSentence("reading", true), "reading");
    assert.strictEqual(networkBarSentence("empty", false), "empty");
  });
});

describe("networkBarStep for networks left out", () => {
  it("says which networks were left out when the account's list joins none of the others", () => {
    const step = networkBarStep({
      tailnetSource: "lazurio-auth",
      account: "signed-in",
      networksProblem: null,
      networksSkipped: ["zoneless"],
    });
    assert.strictEqual(step, "skipped");
    assert.isTrue(offersSignIn(step));
  });

  it("puts a failed read before left-out networks", () => {
    assert.strictEqual(
      networkBarStep({
        tailnetSource: "lazurio-auth",
        account: "signed-in",
        networksProblem: { code: "inconsistent", status: 503, tailnets: [] },
        networksSkipped: ["zoneless"],
      }),
      "not-read",
    );
  });
});

describe("networkBarShown", () => {
  const joined = {
    networkMissing: false,
    account: "signed-in" as const,
    networksProblem: null,
    networksSkipped: [],
  };

  it("shows the bar for a network left out while other networks are joined", () => {
    assert.isTrue(networkBarShown({ ...joined, networksSkipped: ["zoneless"] }));
    assert.strictEqual(
      networkBarStep({ tailnetSource: "lazurio-auth", ...joined, networksSkipped: ["zoneless"] }),
      "skipped",
    );
  });

  it("shows the bar for a read not taken while the saved networks stay joined", () => {
    const failed = {
      ...joined,
      networksProblem: { code: "unavailable" as const, status: 503, tailnets: [] },
    };
    assert.isTrue(networkBarShown(failed));
    assert.strictEqual(networkBarStep({ tailnetSource: "lazurio-auth", ...failed }), "not-read");
  });

  it("keeps the bar away while every network is joined, and shows it when none is", () => {
    assert.isFalse(networkBarShown(joined));
    assert.isFalse(
      networkBarShown({
        ...joined,
        account: "signed-out",
        networksProblem: { code: "unreachable", tailnets: [] },
      }),
    );
    assert.isTrue(networkBarShown({ ...joined, networkMissing: true }));
  });
});
