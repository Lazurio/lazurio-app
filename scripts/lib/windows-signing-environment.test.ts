import { assert, describe, it } from "@effect/vitest";

import {
  WINDOWS_SIGNING,
  WINDOWS_VERIFY,
  windowsSigningProblems,
  type SigningEnvironmentFacts,
  type VerifyEnvironmentFacts,
} from "./windows-signing-environment.ts";

const APPROVER = 16311043;
const TAG = "v0.1.15-nightly.20261216.210";
const REF = `refs/tags/${TAG}`;
const signing: SigningEnvironmentFacts = {
  exists: true,
  reviewers: [{ type: "User", id: APPROVER }],
  adminsCanBypass: false,
  policy: { protectedBranches: false, custom: true },
  totalCount: 1,
  rules: [{ type: "tag", name: TAG }],
};
const verify: VerifyEnvironmentFacts = {
  exists: true,
  adminsCanBypass: false,
  totalCount: 1,
  rules: [{ type: "tag", name: TAG }],
  policy: { protectedBranches: false, custom: true },
};
const check = (
  changes: {
    readonly ref?: string;
    readonly signing?: Partial<SigningEnvironmentFacts>;
    readonly verify?: Partial<VerifyEnvironmentFacts>;
  } = {},
) =>
  windowsSigningProblems({
    ref: changes.ref ?? REF,
    approver: APPROVER,
    signing: { ...signing, ...changes.signing },
    verify: { ...verify, ...changes.verify },
  });

describe("windowsSigningProblems", () => {
  it("lets the signed build run on the nightly's tag through Environments that hold to the rules", () => {
    assert.deepStrictEqual(check(), []);
  });

  it("refuses any ref but a nightly's tag: main, a branch, a stable tag or a pull request", () => {
    for (const ref of [
      "refs/heads/main",
      "refs/heads/agent/windows-stable-signing",
      "refs/tags/v0.1.15",
      "refs/pull/1/merge",
      `refs/tags/${TAG}-other`,
    ]) {
      assert.include(
        check({ ref, signing: { rules: [{ type: "tag", name: TAG }] } }),
        `a signed Windows build runs only on a nightly's tag, not on ${ref}`,
      );
    }
  });

  it("refuses a rule for another tag than the run's, so a stale rule never signs a newer nightly", () => {
    assert.deepStrictEqual(
      check({ signing: { rules: [{ type: "tag", name: "v0.1.15-nightly.20261211.207" }] } }),
      [
        `the Environment ${WINDOWS_SIGNING} must open to exactly one rule, the tag ${TAG}, and no branch`,
      ],
    );
  });

  it("refuses a branch rule, a pattern, a second rule or none", () => {
    for (const rules of [
      [{ type: "branch", name: TAG }],
      [{ type: undefined, name: TAG }],
      [{ type: "tag", name: "v*" }],
      [
        { type: "tag", name: TAG },
        { type: "branch", name: "main" },
      ],
      [],
    ]) {
      assert.deepStrictEqual(
        check({ signing: { rules } }),
        [
          `the Environment ${WINDOWS_SIGNING} must open to exactly one rule, the tag ${TAG}, and no branch`,
        ],
        JSON.stringify(rules),
      );
    }
  });

  it("refuses any ref or protected branches instead of custom rules", () => {
    for (const policy of [null, { protectedBranches: true, custom: false }]) {
      assert.include(
        check({ signing: { policy } }),
        `the Environment ${WINDOWS_SIGNING} must open to custom rules only, not to any ref or protected branches`,
      );
    }
  });

  it("refuses unless the stable approver is the only required reviewer", () => {
    for (const reviewers of [
      [],
      [{ type: "User", id: 1 }],
      [
        { type: "User", id: APPROVER },
        { type: "User", id: 1 },
      ],
      [{ type: "Team", id: APPROVER }],
    ]) {
      assert.deepStrictEqual(
        check({ signing: { reviewers } }),
        [
          `the Environment ${WINDOWS_SIGNING} must have exactly one required reviewer, the user ${APPROVER}`,
        ],
        JSON.stringify(reviewers),
      );
    }
  });

  it("refuses when administrators may bypass, or GitHub does not say", () => {
    for (const adminsCanBypass of [true, undefined]) {
      assert.deepStrictEqual(check({ signing: { adminsCanBypass } }), [
        `the Environment ${WINDOWS_SIGNING} must not let administrators bypass its protection rules`,
      ]);
    }
  });

  it("checks the verification Environment independently even when signing is restricted", () => {
    for (const rules of [
      [],
      [{ type: "branch", name: TAG }],
      [{ type: "tag", name: "v*" }],
      [{ type: "tag", name: "v0.1.15-nightly.20261211.207" }],
      [{ type: undefined, name: TAG }],
      [
        { type: "tag", name: TAG },
        { type: "branch", name: "main" },
      ],
    ]) {
      assert.deepStrictEqual(check({ verify: { rules } }), [
        `the Environment ${WINDOWS_VERIFY} must open to exactly one rule, the tag ${TAG}, and no branch`,
      ]);
    }
  });

  it("refuses a truncated or inconsistent rule count in either Environment", () => {
    for (const totalCount of [0, 2, 101]) {
      assert.isNotEmpty(check({ verify: { totalCount } }));
      assert.isNotEmpty(check({ signing: { totalCount } }));
    }
  });

  it("requires a custom tag policy and an explicit refusal of bypass for verification", () => {
    for (const policy of [
      { protectedBranches: true, custom: false },
      null,
      { protectedBranches: true, custom: true },
      { protectedBranches: false, custom: false },
    ]) {
      assert.deepStrictEqual(check({ verify: { policy } }), [
        `the Environment ${WINDOWS_VERIFY} must open to custom rules only, not to any ref or protected branches`,
      ]);
    }
    for (const adminsCanBypass of [true, undefined]) {
      assert.deepStrictEqual(check({ verify: { adminsCanBypass } }), [
        `the Environment ${WINDOWS_VERIFY} must not let administrators bypass its protection rules`,
      ]);
    }
  });

  it("fails closed on a missing signing or verification Environment, which GitHub would create open", () => {
    assert.deepStrictEqual(check({ signing: { exists: false } }), [
      `the Environment ${WINDOWS_SIGNING} does not exist`,
    ]);
    assert.deepStrictEqual(check({ verify: { exists: false } }), [
      `the Environment ${WINDOWS_VERIFY} does not exist`,
    ]);
  });
});
