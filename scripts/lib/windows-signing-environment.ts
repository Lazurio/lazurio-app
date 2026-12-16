// Both Windows Environments must restrict deployment to this run's nightly tag.
// Signing also requires the stable approver (docs/signing.md).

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

export interface VerifyEnvironmentFacts {
  readonly exists: boolean;
  // Undefined when GitHub does not say, which counts as a bypass.
  readonly adminsCanBypass: boolean | undefined;
  // deployment_branch_policy: null when any ref may deploy.
  readonly policy: { readonly protectedBranches: boolean; readonly custom: boolean } | null;
  readonly totalCount: number;
  readonly rules: ReadonlyArray<DeploymentRule>;
}

export interface SigningEnvironmentFacts extends VerifyEnvironmentFacts {
  readonly reviewers: ReadonlyArray<EnvironmentReviewer>;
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
  for (const [name, environment] of [
    [WINDOWS_SIGNING, input.signing],
    [WINDOWS_VERIFY, input.verify],
  ] as const) {
    if (!environment.exists) {
      problems.push(`the Environment ${name} does not exist`);
      continue;
    }
    if (environment.adminsCanBypass !== false) {
      problems.push(
        `the Environment ${name} must not let administrators bypass its protection rules`,
      );
    }
    const { policy, rules, totalCount } = environment;
    if (policy === null || policy.protectedBranches || !policy.custom) {
      problems.push(
        `the Environment ${name} must open to custom rules only, not to any ref or protected branches`,
      );
    }
    // GitHub paginates these rules. A single visible match alone is insufficient.
    if (
      totalCount !== 1 ||
      rules.length !== 1 ||
      rules[0]?.type !== "tag" ||
      rules[0].name !== tag
    ) {
      problems.push(
        `the Environment ${name} must open to exactly one rule, the tag ${tag ?? "of this run"}, and no branch`,
      );
    }
  }
  const { exists, reviewers } = input.signing;
  if (
    exists &&
    (reviewers.length !== 1 || reviewers[0]?.type !== "User" || reviewers[0].id !== input.approver)
  ) {
    problems.push(
      `the Environment ${WINDOWS_SIGNING} must have exactly one required reviewer, the user ${input.approver}`,
    );
  }
  return problems;
};
