import { assert, describe, it } from "@effect/vitest";

import { environmentProblem } from "./release-environment.ts";

const reviewers = [11, 12, 13].map((id) => ({ type: "User", id }));
const tag = "v0.1.15-nightly.20261217.222";
const protectedEnvironment = {
  exists: true,
  reviewers,
  ownership: { owners: reviewers, humans: reviewers },
  preventSelfReview: true,
  stableTag: tag,
  ref: "refs/tags/" + tag,
  deploymentPolicy: true,
  adminsCanBypass: false,
};

describe("environmentProblem", () => {
  // An administrator could otherwise start a waiting stable release without the approver.
  it("refuses stable when administrators may bypass its rules, or GitHub does not say", () => {
    for (const adminsCanBypass of [true, undefined]) {
      const environment = { ...protectedEnvironment, adminsCanBypass };
      assert.isString(environmentProblem("stable", environment));
    }
  });

  it("lets a protected Environment publish", () => {
    assert.isUndefined(environmentProblem("stable", protectedEnvironment));
    const nightly = { ...protectedEnvironment, reviewers: [] };
    assert.isUndefined(environmentProblem("nightly", nightly));
  });

  it("fails closed on a missing Environment, which GitHub would create unprotected", () => {
    for (const channel of ["stable", "nightly"] as const) {
      const missing = { ...protectedEnvironment, exists: false };
      assert.isString(environmentProblem(channel, missing));
    }
  });

  it("refuses any channel without a deployment policy", () => {
    for (const channel of ["stable", "nightly"] as const) {
      const open = { ...protectedEnvironment, deploymentPolicy: false };
      assert.isString(environmentProblem(channel, open));
    }
  });

  it("requires GitHub to prevent approval by the initiator", () => {
    for (const preventSelfReview of [false, undefined]) {
      const environment = { ...protectedEnvironment, preventSelfReview };
      assert.isString(environmentProblem("stable", environment));
    }
  });

  it("accepts only the current nightly tag", () => {
    for (const stableTag of [undefined, "v*", tag + "1"]) {
      const environment = { ...protectedEnvironment, stableTag };
      assert.isString(environmentProblem("stable", environment));
    }
    const branch = { ...protectedEnvironment, ref: "refs/heads/" + tag };
    assert.isString(environmentProblem("stable", branch));
  });

  it("tracks appointments and removals without granting ownership to a service account", () => {
    const current = [{ type: "User", id: 21 }];
    const owners = [...current, { type: "User", id: 22 }];
    const humans = [...current, ...reviewers];
    const changed = { ...protectedEnvironment, ownership: { owners, humans } };
    assert.isUndefined(environmentProblem("stable", { ...changed, reviewers: current }));
    assert.isString(environmentProblem("stable", changed));
    assert.isString(environmentProblem("stable", { ...changed, reviewers: owners }));
    for (const ownership of [
      undefined,
      { owners: [], humans },
      { owners, humans: [] },
      { owners, humans: reviewers },
      { owners: [...owners, ...current], humans },
      { owners, humans: [...humans, ...current] },
      { owners: [{ type: "Bot", id: 21 }], humans },
      { owners, humans: [{ type: "Bot", id: 21 }] },
    ]) {
      assert.isString(environmentProblem("stable", { ...changed, reviewers: current, ownership }));
    }
  });

  it("accepts exactly the verified human Owners in any order", () => {
    const reordered = { ...protectedEnvironment, reviewers: reviewers.toReversed() };
    assert.isUndefined(environmentProblem("stable", reordered));
    for (const entries of [
      [],
      reviewers.slice(0, 1),
      reviewers.slice(0, 2),
      [...reviewers, { type: "User", id: 1 }],
      [...reviewers.slice(0, 2), { type: "User", id: 1 }],
      [...reviewers.slice(0, 2), { type: "User", id: 12 }],
      [...reviewers.slice(0, 2), { type: "Team", id: 13 }],
    ]) {
      const environment = { ...protectedEnvironment, reviewers: entries };
      assert.isString(environmentProblem("stable", environment), JSON.stringify(entries));
    }
  });
});
