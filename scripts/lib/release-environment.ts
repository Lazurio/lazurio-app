// Whether a release Environment protects its publication (docs/adr/0005, point 3), failing closed:
// GitHub creates an unknown Environment unprotected, accepts any one required reviewer and lets
// administrators bypass by default. Stable requires a separate reviewer and no bypass.
// Windows signing has its own independent policy.

interface EnvironmentReviewer {
  readonly type: string;
  readonly id: number;
}

const uniqueUsers = (accounts: ReadonlyArray<EnvironmentReviewer>) => {
  const ids = new Set<number>();
  for (const { id, type } of accounts) {
    if (!Number.isSafeInteger(id) || id <= 0 || ids.has(id)) return undefined;
    ids.add(id);
    if (type !== "User") return undefined;
  }
  return ids;
};

// Configuration only. An account's role does not prove a human release decision.
const matchesOwners = (facts: EnvironmentFacts) => {
  if (!facts.owners) return false;
  const owners = uniqueUsers(facts.owners);
  const reviewers = uniqueUsers(facts.reviewers);
  if (!owners || !reviewers || reviewers.size === 0) return false;
  return reviewers.size === owners.size && [...owners].every((id) => reviewers.has(id));
};

export interface EnvironmentFacts {
  readonly owners: ReadonlyArray<EnvironmentReviewer> | undefined;
  readonly exists: boolean;
  readonly reviewers: ReadonlyArray<EnvironmentReviewer>;
  readonly preventSelfReview: boolean | undefined;
  readonly stableTag: string | undefined;
  readonly ref: string;
  readonly deploymentPolicy: boolean;
  // Undefined when GitHub does not say, which counts as a bypass.
  readonly adminsCanBypass: boolean | undefined;
}

export const environmentProblem = (
  channel: "nightly" | "stable",
  facts: EnvironmentFacts,
): string | undefined => {
  const name = `lazurio-app-${channel}`;
  if (!facts.exists) return `the Environment ${name} does not exist`;
  if (!facts.deploymentPolicy) return `the Environment ${name} allows deployments from any ref`;
  if (channel === "stable") {
    if (!matchesOwners(facts)) {
      return `the Environment ${name} must match the current GitHub Organization Owners`;
    }
    if (facts.preventSelfReview !== true) {
      return `the Environment ${name} must prevent self-review`;
    }
    if (
      !facts.stableTag ||
      !/^v\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/u.test(facts.stableTag) ||
      facts.ref !== `refs/tags/${facts.stableTag}`
    ) {
      return `the Environment ${name} must allow only this run's nightly tag`;
    }
    if (facts.adminsCanBypass !== false) {
      return `the Environment ${name} must not let administrators bypass its protection rules`;
    }
  }
  return undefined;
};
