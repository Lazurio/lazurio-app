// Fails unless the release Environment of RELEASE_CHANNEL protects its publication
// (lib/release-environment.ts), and for stable unless the signed Windows build may reach its
// identity only on this run's nightly tag (lib/windows-signing-environment.ts). Reads GitHub's API
// through HttpClient and Schema.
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

const Environments = Schema.Struct({
  environments: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      protection_rules: Schema.Array(
        Schema.Struct({
          type: Schema.String,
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
  branch_policies: Schema.Array(
    Schema.Struct({ name: Schema.String, type: Schema.optional(Schema.String) }),
  ),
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
  const stableApprover = yield* Config.Int("RELEASE_STABLE_APPROVER_ID");
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const get = (path: string) =>
    client
      .execute(
        HttpClientRequest.get(`https://api.github.com/repos/${repository}${path}`).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bearerToken(Redacted.value(token)),
          HttpClientRequest.setHeader("x-github-api-version", "2022-11-28"),
        ),
      )
      .pipe(Effect.flatMap((response) => response.json));
  const listed = yield* get("/environments?per_page=100").pipe(Effect.flatMap(decodeEnvironments));
  const environment = listed.environments.find((item) => item.name === `lazurio-app-${channel}`);
  const problem = environmentProblem(
    channel,
    {
      exists: environment !== undefined,
      reviewers: (environment?.protection_rules ?? [])
        .filter((rule) => rule.type === "required_reviewers")
        .flatMap((rule) => rule.reviewers ?? [])
        .map((entry) => ({ type: entry.type, id: entry.reviewer.id })),
      deploymentPolicy: environment?.deployment_branch_policy != null,
      adminsCanBypass: environment?.can_admins_bypass,
    },
    stableApprover,
  );
  if (problem !== undefined) return yield* new UnprotectedEnvironment({ problem });
  yield* Effect.logInfo(`the Environment lazurio-app-${channel} protects the release`);
  if (channel !== "stable") return;
  // Only a stable build signs Windows, and only through these two Environments (docs/signing.md).
  const signing = listed.environments.find((item) => item.name === WINDOWS_SIGNING);
  const verify = listed.environments.find((item) => item.name === WINDOWS_VERIFY);
  const rules =
    signing === undefined
      ? []
      : (yield* get(
          `/environments/${WINDOWS_SIGNING}/deployment-branch-policies?per_page=100`,
        ).pipe(Effect.flatMap(decodeDeploymentRules))).branch_policies;
  const policyOf = (environment: typeof signing) =>
    environment?.deployment_branch_policy == null
      ? null
      : {
          protectedBranches: environment.deployment_branch_policy.protected_branches,
          custom: environment.deployment_branch_policy.custom_branch_policies,
        };
  const windowsProblems = windowsSigningProblems({
    ref: yield* Config.String("GITHUB_REF"),
    approver: stableApprover,
    signing: {
      exists: signing !== undefined,
      reviewers: (signing?.protection_rules ?? [])
        .filter((rule) => rule.type === "required_reviewers")
        .flatMap((rule) => rule.reviewers ?? [])
        .map((entry) => ({ type: entry.type, id: entry.reviewer.id })),
      adminsCanBypass: signing?.can_admins_bypass,
      policy: policyOf(signing),
      rules: rules.map((rule) => ({ type: rule.type, name: rule.name })),
    },
    verify: { exists: verify !== undefined, policy: policyOf(verify) },
  });
  if (windowsProblems.length > 0) {
    return yield* new UnprotectedEnvironment({ problem: windowsProblems.join("; ") });
  }
  yield* Effect.logInfo(`the Environment ${WINDOWS_SIGNING} opens only to this run's nightly tag`);
});

NodeRuntime.runMain(
  program.pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))),
);
