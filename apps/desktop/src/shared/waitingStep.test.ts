import { assert, describe, it } from "@effect/vitest";

import type { TailnetStatus } from "./bridge.ts";
import {
  helpFrom,
  stepAfterFailure,
  waitingStep,
  waitingStepFor,
  waitsWithoutAction,
} from "./waitingStep.ts";

const running: TailnetStatus = { tailnet: "a", state: "running", addresses: ["100.64.0.2"] };
const signIn: TailnetStatus = { tailnet: "b", state: "needs-login", canCopySignIn: true };
const starting: TailnetStatus = { tailnet: "c", state: "starting" };
const keyDenied: TailnetStatus = {
  tailnet: "d",
  state: "stopped",
  problem: "the key did not open",
  reason: "key-unreadable",
};
const keyNotSaved: TailnetStatus = {
  tailnet: "e",
  state: "stopped",
  problem: "its sealed key cannot be written",
  reason: "key-not-saved",
  files: { keyFile: "/k/e.key", stateDirectory: "/k/e" },
};

describe("the step the waiting page names", () => {
  it("names the step of the page's own tailnet", () => {
    assert.strictEqual(waitingStep(keyDenied), "key-unopened");
    // A key that was not saved, or state that cannot be read, is not a key the system refused.
    assert.strictEqual(waitingStep(keyNotSaved), "key");
    assert.strictEqual(waitingStep(signIn), "sign-in");
    assert.strictEqual(waitingStep(starting), "connecting");
    // The network runs and the Environment does not answer: not approved yet, or not running.
    assert.strictEqual(waitingStep(running), "unreachable");
  });

  it("names none without the tailnet's status, or for a stop the person cannot act on", () => {
    assert.isUndefined(waitingStep(undefined));
    assert.isUndefined(
      waitingStep({ tailnet: "f", state: "stopped", problem: "the helper ended" }),
    );
  });

  it("never lets another Organization's network stand in for the page's own", () => {
    const all = [running, signIn, starting, keyDenied, keyNotSaved];
    // The page's network runs while others wait for a sign-in or have a key problem.
    assert.strictEqual(waitingStepFor(all, "a"), "unreachable");
    assert.strictEqual(waitingStepFor(all, "b"), "sign-in");
    assert.strictEqual(waitingStepFor(all, "c"), "connecting");
    assert.strictEqual(waitingStepFor(all, "d"), "key-unopened");
    // A page no tailnet serves, or a tailnet without status yet, names no step.
    assert.isUndefined(waitingStepFor(all, undefined));
    assert.isUndefined(waitingStepFor(all, "unknown"));
  });
});

describe("the waiting page with nothing to press", () => {
  it("leaves only the way to the Overview while the Environment or an unknown step waits", () => {
    // A network stopped without a reason the person can act on, or missing from the status.
    assert.isTrue(waitsWithoutAction(true, undefined));
  });

  it("keeps the step's own button where the person can act, and every failure's buttons", () => {
    for (const step of ["unreachable", "sign-in", "connecting", "key", "key-unopened"] as const) {
      assert.isFalse(waitsWithoutAction(true, step), step);
    }
    assert.isFalse(waitsWithoutAction(false, undefined));
  });
});

describe("The page that says it cannot connect", () => {
  it("shows only after a load failed while the network ran, so a healthy start never flashes it", () => {
    assert.strictEqual(stepAfterFailure("unreachable", false), "connecting");
    assert.strictEqual(stepAfterFailure("unreachable", true), "unreachable");
    assert.strictEqual(stepAfterFailure("sign-in", false), "sign-in");
    assert.isUndefined(stepAfterFailure(undefined, true));
  });

  it("names who helps by the person's own list, and both where the list does not say", () => {
    const read = { tailnetSource: "lazurio-auth", networksPersonal: ["mine"] } as const;
    assert.strictEqual(helpFrom(read, "mine"), "support");
    assert.strictEqual(helpFrom(read, "example-org"), "admin");
    assert.strictEqual(helpFrom(read, undefined), "either");
    // Not read in this run yet, or networks that IT, the person or the build chose.
    assert.strictEqual(helpFrom({ tailnetSource: "lazurio-auth" }, "mine"), "either");
    assert.strictEqual(helpFrom({ ...read, tailnetSource: "policy" }, "example-org"), "either");
  });
});
