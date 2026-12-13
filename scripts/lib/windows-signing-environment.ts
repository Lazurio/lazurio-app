// Whether a signed Windows stable build may reach its identity (docs/signing.md): only on a
// nightly's tag, through lazurio-app-windows-signing opened to that one tag and no branch, with
// the stable approver alone and no bypass, and with lazurio-app-windows-verify under a policy.
// Fails closed on anything GitHub does not say.

export const WINDOWS_SIGNING = "lazurio-app-windows-signing";
export const WINDOWS_VERIFY = "lazurio-app-windows-verify";

const NIGHTLY_TAG_REF = /^refs\/tags\/(v\d+\.\d+\.\d+-nightly\.\d{8}\.\d+)$/u;

interface EnvironmentReviewer {
  readonly type: string;
  readonly id: number;
}

// One rule of an Environment's custom deployment policy, as GitHub lists it.
interface DeploymentRule {
  readonly type: string | undefined;
  readonly name: string;
}

export interface SigningEnvironmentFacts {
  readonly exists: boolean;
  readonly reviewers: ReadonlyArray<EnvironmentReviewer>;
  // Undefined when GitHub does not say, which counts as a bypass.
  readonly adminsCanBypass: boolean | undefined;
  // deployment_branch_policy: null when any ref may deploy.
  readonly policy: { readonly protectedBranches: boolean; readonly custom: boolean } | null;
  readonly rules: ReadonlyArray<DeploymentRule>;
}

export interface VerifyEnvironmentFacts {
  readonly exists: boolean;
  readonly policy: { readonly protectedBranches: boolean; readonly custom: boolean } | null;
}

export const windowsSigningProblems = (input: {
  readonly ref: string;
  readonly approver: number;
  readonly signing: SigningEnvironmentFacts;
  readonly verify: VerifyEnvironmentFacts;
}): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  const tag = NIGHTLY_TAG_REF.exec(input.ref)?.[1];
  if (tag === undefined) {
    problems.push(`a signed Windows build runs only on a nightly's tag, not on ${input.ref}`);
  }
  const signing = input.signing;
  if (!signing.exists) {
    problems.push(`the Environment ${WINDOWS_SIGNING} does not exist`);
  } else {
    const onlyApprover =
      signing.reviewers.length === 1 &&
      signing.reviewers[0]?.type === "User" &&
      signing.reviewers[0].id === input.approver;
    if (!onlyApprover) {
      problems.push(
        `the Environment ${WINDOWS_SIGNING} must have exactly one required reviewer, the user ${input.approver}`,
      );
    }
    if (signing.adminsCanBypass !== false) {
      problems.push(
        `the Environment ${WINDOWS_SIGNING} must not let administrators bypass its protection rules`,
      );
    }
    if (signing.policy === null || signing.policy.protectedBranches || !signing.policy.custom) {
      problems.push(
        `the Environment ${WINDOWS_SIGNING} must open to custom rules only, not to any ref or protected branches`,
      );
    }
    const onlyTheTag =
      signing.rules.length === 1 &&
      signing.rules[0]?.type === "tag" &&
      signing.rules[0].name === tag;
    if (!onlyTheTag) {
      problems.push(
        `the Environment ${WINDOWS_SIGNING} must open to exactly one rule, the tag ${tag ?? "of this run"}, and no branch`,
      );
    }
  }
  if (!input.verify.exists) {
    problems.push(`the Environment ${WINDOWS_VERIFY} does not exist`);
  } else if (input.verify.policy === null) {
    problems.push(`the Environment ${WINDOWS_VERIFY} allows deployments from any ref`);
  }
  return problems;
};
