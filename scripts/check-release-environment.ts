// Check the publication gate for both channels. For stable, also check the deployment rules
// on the Windows signing and verification Environments against this run's nightly tag.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { environmentProblem } from "./lib/release-environment.ts";
import {
  WINDOWS_SIGNING,
  WINDOWS_VERIFY,
  windowsSigningProblems,
} from "./lib/windows-signing-environment.ts";

const decodeAccounts = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: Schema.Number, type: Schema.String })),
);

const Environments = Schema.Struct({
  environments: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      protection_rules: Schema.Array(
        Schema.Struct({
          type: Schema.String,
          prevent_self_review: Schema.optional(Schema.Boolean),
          reviewers: Schema.optional(
            Schema.Array(
              Schema.Struct({
                type: Schema.String,
                reviewer: Schema.Struct({ id: Schema.Number }),
              }),
            ),
          ),
        }),
      ),
      deployment_branch_policy: Schema.NullOr(
        Schema.Struct({
          protected_branches: Schema.Boolean,
          custom_branch_policies: Schema.Boolean,
        }),
      ),
      can_admins_bypass: Schema.optional(Schema.Boolean),
    }),
  ),
});
const decodeEnvironments = Schema.decodeUnknownEffect(Environments);

const DeploymentRules = Schema.Struct({
  total_count: Schema.Number.check(Schema.isInt()),
  branch_policies: Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.String })),
});
const decodeDeploymentRules = Schema.decodeUnknownEffect(DeploymentRules);

class UnprotectedEnvironment extends Schema.TaggedError<UnprotectedEnvironment>()(
  "UnprotectedEnvironment",
  { problem: Schema.String },
) {
  override get message(): string {
    return `${this.problem}; nothing is published until it is set up (docs/adr/0005, point 3)`;
  }
}

const program = Effect.gen(function* () {
  const channel = yield* Config.Literals(["nightly", "stable"], "RELEASE_CHANNEL");
  const repository = yield* Config.String("GITHUB_REPOSITORY");
  const token = yield* Config.Redacted("GITHUB_TOKEN");
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const get = (path: string) =>
    client
      .execute(
        HttpClientRequest.get(`https://api.github.com${path}`).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bearerToken(Redacted.value(token)),
          HttpClientRequest.setHeader("x-github-api-version", "2022-11-28"),
        ),
      )
      .pipe(Effect.flatMap((response) => response.json));
  const listed = yield* get(`/repos/${repository}/environments?per_page=100`).pipe(
    Effect.flatMap(decodeEnvironments),
  );
  const readProtection = Effect.fn("readProtection")(function* (
    name: typeof WINDOWS_SIGNING | typeof WINDOWS_VERIFY | `lazurio-app-${typeof channel}`,
  ) {
    const item = listed.environments.find((entry) => entry.name === name);
    const policy = item?.deployment_branch_policy;
    const rules =
      channel === "stable" && policy?.custom_branch_policies
        ? yield* get(
            `/repos/${repository}/environments/${name}/deployment-branch-policies?per_page=100`,
          ).pipe(Effect.flatMap(decodeDeploymentRules))
        : undefined;
    const required = item?.protection_rules.filter((rule) => rule.type === "required_reviewers");
    return {
      preventSelfReview: required?.length === 1 ? required[0]?.prevent_self_review : undefined,
      exists: item !== undefined,
      adminsCanBypass: item?.can_admins_bypass,
      policy:
        policy == null
          ? null
          : {
              protectedBranches: policy.protected_branches,
              custom: policy.custom_branch_policies,
            },
      totalCount: rules?.total_count ?? 0,
      rules: rules?.branch_policies ?? [],
      reviewers: (required ?? [])
        .flatMap((rule) => rule.reviewers ?? [])
        .map((entry) => ({ type: entry.type, id: entry.reviewer.id })),
    };
  });
  const ref = channel === "stable" ? yield* Config.String("GITHUB_REF") : "";
  const gate = yield* readProtection(`lazurio-app-${channel}`);
  // The team attests human identity only. Both reads must succeed in the same organization.
  const readAccounts = Effect.fn("readAccounts")(function* (path: string) {
    const accounts: Array<{ id: number; type: string }> = [];
    for (let page = 1; ; page++) {
      const entries = yield* get(`${path}&per_page=100&page=${page}`).pipe(
        Effect.flatMap(decodeAccounts),
      );
      accounts.push(...entries);
      if (entries.length < 100) return accounts;
    }
  });
  const org = repository.split("/")[0];
  const ownership =
    channel === "stable"
      ? {
          owners: yield* readAccounts(`/orgs/${org}/members?role=admin`),
          humans: yield* readAccounts(`/orgs/${org}/teams/verified-humans/members?role=all`),
        }
      : undefined;
  const problem = environmentProblem(channel, {
    ...gate,
    ownership,
    deploymentPolicy: gate.policy !== null,
    ref,
    stableTag:
      gate.policy?.custom &&
      !gate.policy.protectedBranches &&
      gate.totalCount === 1 &&
      gate.rules.length === 1 &&
      gate.rules[0]?.type === "tag"
        ? gate.rules[0].name
        : undefined,
  });
  if (problem !== undefined) return yield* new UnprotectedEnvironment({ problem });
  yield* Effect.logInfo(`the Environment lazurio-app-${channel} protects the release`);
  if (channel !== "stable") return;

  // Only a stable build signs Windows, and only through these two Environments (docs/signing.md).
  const windowsProblems = windowsSigningProblems({
    ref,
    approver: yield* Config.Int("RELEASE_WINDOWS_SIGNING_APPROVER_ID"),
    signing: yield* readProtection(WINDOWS_SIGNING),
    verify: yield* readProtection(WINDOWS_VERIFY),
  });
  if (windowsProblems.length > 0) {
    return yield* new UnprotectedEnvironment({ problem: windowsProblems.join("; ") });
  }
  yield* Effect.logInfo(
    `${WINDOWS_SIGNING} and ${WINDOWS_VERIFY} open only to this run's nightly tag`,
  );
});

NodeRuntime.runMain(
  program.pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))),
);
