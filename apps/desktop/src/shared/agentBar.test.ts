import { assert, describe, it } from "@effect/vitest";

import type { DeviceStatus, TailnetStatus } from "./bridge.ts";
import { stripLabelOf, updateBarAction, updateBarShown, workingAgent } from "./agentBar.ts";

type Waiting = Extract<TailnetStatus, { state: "needs-login" }>;

const status = (agent: DeviceStatus["agent"], state: DeviceStatus["state"] = "ready") =>
  ({
    state,
    environments: [],
    agent,
    account: "signed-out",
    switches: [],
    addable: null,
  }) satisfies DeviceStatus;

const quiet = {
  tailnets: [],
  networkMissing: false,
  account: "signed-in",
  networksProblem: null,
  networksSkipped: [],
  updateWaits: null,
  updates: { channel: "latest", state: { phase: "idle" } },
} as const;

describe("the strip's label", () => {
  it("says an agent works only while one holds the computer", () => {
    const working = status({ environmentId: "https://launchpad.bob.lazurio.io", label: "Bob" });
    assert.deepStrictEqual(workingAgent(working), {
      environmentId: "https://launchpad.bob.lazurio.io",
      label: "Bob",
    });
    assert.strictEqual(stripLabelOf(working, quiet), "agent");
    assert.isNull(workingAgent(status(null)));
    assert.strictEqual(stripLabelOf(status(null), quiet), "none");
  });

  it("says nothing of an agent when nobody knows whether one works, or Agent Desktop is absent", () => {
    // The lost helper's warning lives in the Agent Desktop window; the label offers only Stop,
    // which cannot reach a lost helper.
    assert.strictEqual(stripLabelOf(status("unknown", "lost"), quiet), "none");
    assert.strictEqual(stripLabelOf(null, quiet), "none");
  });

  it("puts the agent before the networks, and the networks before an update", () => {
    const working = status({ environmentId: "https://launchpad.bob.lazurio.io", label: "Bob" });
    const missing = { ...quiet, networkMissing: true, account: "signed-out" } as const;
    const waits = { ...quiet, updateWaits: { version: "0.1.14", reason: "failed" } } as const;
    assert.strictEqual(
      stripLabelOf(working, { ...missing, updateWaits: waits.updateWaits }),
      "agent",
    );
    assert.strictEqual(
      stripLabelOf(status(null), { ...missing, updateWaits: waits.updateWaits }),
      "network",
    );
    assert.strictEqual(stripLabelOf(status("unknown", "lost"), missing), "network");
    assert.strictEqual(stripLabelOf(null, waits), "update");
    // A ready update says so too, after the networks (variant B's "Lazurio App …" with Update).
    const ready = {
      ...quiet,
      updates: { channel: "latest", state: { phase: "ready", version: "0.1.14" } },
    } as const;
    assert.strictEqual(stripLabelOf(null, ready), "update");
    assert.strictEqual(stripLabelOf(null, { ...ready, networkMissing: true }), "network");
    // Before the app's status arrives, only an agent.
    assert.strictEqual(stripLabelOf(status(null), undefined), "none");
  });
});

describe("the label of the networks this device is not in", () => {
  const waiting = (more: Pick<Waiting, "step" | "problem">) =>
    ({
      ...quiet,
      tailnets: [{ tailnet: "example-org", state: "needs-login", canCopySignIn: true, ...more }],
      updateWaits: { version: "0.1.14", reason: "failed" },
    }) as const;

  it("offers the click before an update, and says nothing while the app connects by itself", () => {
    assert.strictEqual(stripLabelOf(null, waiting({ step: "click" })), "connect");
    assert.strictEqual(
      stripLabelOf(null, waiting({ step: "failed", problem: "unreachable" })),
      "connect",
    );
    assert.notStrictEqual(stripLabelOf(null, waiting({ step: "connecting" })), "connect");
  });
});

describe("the label after an update that could not install", () => {
  it("shows while the note of this start lasts", () => {
    assert.isTrue(updateBarShown({ updateWaits: { version: "0.1.11", reason: "administrator" } }));
    assert.isFalse(updateBarShown({ updateWaits: null }));
  });

  it("offers the install only once the update is ready, and the app's status before", () => {
    const at = (state: Parameters<typeof updateBarAction>[0]["updates"]["state"]) =>
      updateBarAction({ updates: { channel: "latest", state } });
    // The start checks after a while: until then, and while it downloads or after a failed check,
    // a click on install would do nothing.
    assert.strictEqual(at({ phase: "idle" }), "status");
    assert.strictEqual(at({ phase: "checking" }), "status");
    assert.strictEqual(at({ phase: "downloading", version: "0.1.11" }), "status");
    assert.strictEqual(at({ phase: "failed", problem: "feed failed" }), "status");
    assert.strictEqual(at({ phase: "ready", version: "0.1.11" }), "install");
  });
});
