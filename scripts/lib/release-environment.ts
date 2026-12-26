// Whether a release Environment protects its publication (docs/adr/0005, point 3), failing closed:
// GitHub creates an unknown Environment unprotected, accepts any one required reviewer and lets
// administrators bypass by default. Stable requires a separate reviewer and no bypass.
// Windows signing has its own independent policy.

interface EnvironmentReviewer {
  readonly type: string;
  readonly id: number;
}

interface Ownership {
  readonly owners: ReadonlyArray<EnvironmentReviewer>;
  readonly humans: ReadonlyArray<EnvironmentReviewer>;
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

const matchesOwners = (facts: EnvironmentFacts) => {
  if (!facts.ownership) return false;
  const owners = uniqueUsers(facts.ownership.owners);
  const humans = uniqueUsers(facts.ownership.humans);
  const reviewers = uniqueUsers(facts.reviewers);
  if (!owners || !humans || !reviewers || reviewers.size === 0) return false;
  const eligible = [...owners].filter((id) => humans.has(id));
  return eligible.length === reviewers.size && eligible.every((id) => reviewers.has(id));
};

export interface EnvironmentFacts {
  readonly ownership: Ownership | undefined;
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
      return `the Environment ${name} must match the current verified human Organization Owners`;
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
