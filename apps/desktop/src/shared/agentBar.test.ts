import { assert, describe, it } from "@effect/vitest";

import type { DeviceStatus } from "./bridge.ts";
import {
  AGENT_BAR_HEIGHT,
  agentBarHeight,
  updateBarAction,
  updateBarShown,
  workingAgent,
} from "./agentBar.ts";

const status = (agent: DeviceStatus["agent"], state: DeviceStatus["state"] = "ready") =>
  ({
    state,
    environments: [],
    agent,
    account: "signed-out",
    switches: [],
    addable: null,
  }) satisfies DeviceStatus;

describe("the agent's bar", () => {
  it("shows only while an agent holds the computer", () => {
    const working = status({ environmentId: "https://launchpad.bob.lazurio.io", label: "Bob" });
    assert.deepStrictEqual(workingAgent(working), {
      environmentId: "https://launchpad.bob.lazurio.io",
      label: "Bob",
    });
    assert.strictEqual(agentBarHeight(working), AGENT_BAR_HEIGHT);
    assert.isNull(workingAgent(status(null)));
    assert.strictEqual(agentBarHeight(status(null)), 0);
  });

  it("hides when nobody knows whether an agent works, or Agent Desktop is absent", () => {
    // The lost helper's warning lives in the Agent Desktop window; the bar offers only Stop, which
    // cannot reach a lost helper.
    assert.strictEqual(agentBarHeight(status("unknown", "lost")), 0);
    assert.strictEqual(agentBarHeight(null), 0);
  });

  it("says on every page that the Organization's network is missing, while no agent works", () => {
    assert.strictEqual(agentBarHeight(status(null), true), AGENT_BAR_HEIGHT);
    assert.strictEqual(agentBarHeight(null, true), AGENT_BAR_HEIGHT);
    assert.strictEqual(agentBarHeight(status("unknown", "lost"), true), AGENT_BAR_HEIGHT);
  });
});

describe("the bar after an update that could not install", () => {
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
