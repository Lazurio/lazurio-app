import { assert, describe, it } from "@effect/vitest";

import { environmentProblem } from "./release-environment.ts";

const reviewers = [{ type: "User", id: 11 }];
const tag = "v0.1.15-nightly.20261217.222";
const protectedEnvironment = {
  exists: true,
  reviewers,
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

  it("accepts the reviewers configured by GitHub without an additional roster", () => {
    const user = { type: "User", id: 21 };
    const team = { type: "Team", id: 21 };
    for (const entries of [[user], [team], [user, team]]) {
      const environment = { ...protectedEnvironment, reviewers: entries };
      assert.isUndefined(environmentProblem("stable", environment));
    }
  });

  it("refuses a missing or malformed reviewer configuration", () => {
    for (const entries of [
      [],
      [{ type: "User", id: 0 }],
      [{ type: "Team", id: 1.5 }],
      [...reviewers, { type: "Unknown", id: 1 }],
    ]) {
      const environment = { ...protectedEnvironment, reviewers: entries };
      assert.isString(environmentProblem("stable", environment), JSON.stringify(entries));
    }
  });
});
