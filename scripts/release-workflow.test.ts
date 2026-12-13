import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { load } from "js-yaml";

// The release workflow as committed, read the way GitHub reads it: a stable build for Windows
// reaches its signing identity only behind the guard, and nothing signed leaves it readable before
// the verify job checked it and the approver let the release job publish it (docs/signing.md).

interface Step {
  readonly uses?: string;
  readonly name?: string;
  readonly if?: string;
  readonly with?: Readonly<Record<string, unknown>>;
}

interface Job {
  readonly needs?: ReadonlyArray<string> | string;
  readonly if?: string;
  readonly environment?: string;
  readonly permissions?: Readonly<Record<string, string>>;
  readonly steps?: ReadonlyArray<Step>;
}

interface Workflow {
  readonly on: Readonly<Record<string, unknown>>;
  readonly permissions?: Readonly<Record<string, string>>;
  readonly jobs: Readonly<Record<string, Job>>;
}

class UnreadableWorkflow extends Schema.TaggedError<UnreadableWorkflow>()(
  "UnreadableWorkflow",
  {},
) {}

const readWorkflowFile = (fileName: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const text = yield* fileSystem.readFileString(
      path.resolve(import.meta.dirname, "..", ".github", "workflows", fileName),
    );
    // js-yaml parses `on` as a key, unlike YAML 1.1's boolean.
    return yield* Effect.try({
      try: () => load(text) as Workflow,
      catch: () => new UnreadableWorkflow(),
    });
  }).pipe(Effect.provide(NodeServices.layer));

const readWorkflow = readWorkflowFile("release.yml");

// The job or step as text, to look for a name anywhere in it.
const textOf = (job: Job | undefined): string => JSON.stringify(job ?? {});
const stepText = (step: Step | undefined): string => JSON.stringify(step ?? {});

const needsOf = (job: Job | undefined): ReadonlyArray<string> =>
  job?.needs === undefined ? [] : typeof job.needs === "string" ? [job.needs] : job.needs;
const uses = (job: Job | undefined, action: string): ReadonlyArray<Step> =>
  (job?.steps ?? []).filter((step) => step.uses?.startsWith(`${action}@`) === true);

describe("release.yml", () => {
  it.effect("keeps its events and refs: CI on main, the schedule and a run by hand", () =>
    Effect.gen(function* () {
      const workflow = yield* readWorkflow;
      assert.deepStrictEqual(Object.keys(workflow.on).sort(), [
        "schedule",
        "workflow_dispatch",
        "workflow_run",
      ]);
      const plan = workflow.jobs["plan"]?.if ?? "";
      assert.include(plan, "github.repository == 'Lazurio/lazurio-app'");
      assert.include(
        plan,
        "github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v')",
      );
    }),
  );

  it.effect("signs Windows only in build-windows-stable, for stable, behind the guard", () =>
    Effect.gen(function* () {
      const workflow = yield* readWorkflow;
      const signed = workflow.jobs["build-windows-stable"];
      assert.deepStrictEqual([...needsOf(signed)].sort(), ["guard", "plan", "trial"]);
      assert.include(signed?.if ?? "", "needs.plan.outputs.channel == 'stable'");
      assert.strictEqual(signed?.environment, "lazurio-app-windows-signing");
      // The matrix builds Windows only for a nightly, and never with an identity.
      const environment = workflow.jobs["build"]?.environment ?? "";
      assert.match(
        environment,
        /^\$\{\{ matrix\.name == 'win-x64' && 'lazurio-app-unsigned' \|\|/u,
      );
      assert.notInclude(textOf(workflow.jobs["build"]), "lazurio-app-windows-signing");
    }),
  );

  it.effect("lets nothing signed leave the signing job readable or attested", () =>
    Effect.gen(function* () {
      const workflow = yield* readWorkflow;
      const signed = workflow.jobs["build-windows-stable"];
      assert.isUndefined(signed?.permissions?.["attestations"]);
      assert.lengthOf(uses(signed, "actions/attest-build-provenance"), 0);
      const uploads = uses(signed, "actions/upload-artifact");
      assert.lengthOf(uploads, 1);
      assert.strictEqual(uploads[0]?.with?.["name"], "windows-stable-sealed");
      assert.match(String(uploads[0]?.with?.["path"]), /\.cms$/u);
      assert.strictEqual(uploads[0]?.with?.["retention-days"], 1);
      // The signatures are checked before the files are sealed and handed on.
      const names = (signed?.steps ?? []).map((step) => step.name ?? step.uses ?? "");
      assert.isBelow(
        names.indexOf("Signatures before anything leaves"),
        names.indexOf("Seal the Windows files"),
      );
    }),
  );

  it.effect(
    "verifies without the signing identity, attests only what it checked, uploads nothing",
    () =>
      Effect.gen(function* () {
        const workflow = yield* readWorkflow;
        const verify = workflow.jobs["verify-windows-stable"];
        assert.deepStrictEqual([...needsOf(verify)].sort(), ["build-windows-stable", "plan"]);
        assert.strictEqual(verify?.environment, "lazurio-app-windows-verify");
        assert.lengthOf(uses(verify, "azure/login"), 0);
        assert.notInclude(textOf(verify), "AZURE_SIGNING_ENDPOINT");
        assert.lengthOf(uses(verify, "actions/upload-artifact"), 0);
        const names = (verify?.steps ?? []).map((step) => step.name ?? step.uses ?? "");
        const attest = names.findIndex((name) =>
          name.startsWith("actions/attest-build-provenance@"),
        );
        assert.isAbove(attest, names.indexOf("Signatures of the installed copy"));
        assert.isAbove(attest, names.indexOf("Isolated acceptance of the candidate"));
        assert.isAbove(names.indexOf("Isolated acceptance of the candidate"), -1);
        assert.isAbove(names.indexOf("Signatures of the installed copy"), -1);
      }),
  );

  it.effect(
    "publishes a stable only after the verify job, and opens its Windows files only then",
    () =>
      Effect.gen(function* () {
        const workflow = yield* readWorkflow;
        const release = workflow.jobs["release"];
        assert.includeMembers(
          [...needsOf(release)],
          ["verify-windows-stable", "build-windows-stable"],
        );
        assert.include(
          release?.if ?? "",
          "needs.plan.outputs.channel != 'stable' || needs.verify-windows-stable.result == 'success'",
        );
        assert.strictEqual(release?.environment, "lazurio-app-${{ needs.plan.outputs.channel }}");
        // The manifests job never sees a readable Windows file of a stable.
        assert.notInclude(textOf(workflow.jobs["manifests"]), "windows-stable-sealed");
      }),
  );

  it.effect(
    "uses pinned TrustedSigning via signtoolOptions.sign and never azureSignOptions in release.yml",
    () =>
      Effect.gen(function* () {
        const workflow = yield* readWorkflow;
        for (const [name, job] of Object.entries(workflow.jobs)) {
          assert.notInclude(
            textOf(job),
            "azureSignOptions",
            `job ${name} must not invoke WindowsSignAzureManager`,
          );
        }
        const signed = workflow.jobs["build-windows-stable"];
        const names = (signed?.steps ?? []).map((step) => step.name ?? step.uses ?? "");
        const prepareIndex = names.indexOf("Prepare pinned TrustedSigning");
        const loginIndex = names.findIndex((name) => name.startsWith("azure/login@"));
        const packageIndex = names.indexOf("Package");
        assert.isAbove(prepareIndex, -1);
        assert.isBelow(prepareIndex, loginIndex);
        assert.isBelow(loginIndex, packageIndex);
        assert.include(textOf(signed), "electron-builder.windows-signing.yml");
        assert.include(textOf(signed), "signtoolOptions.publisherName");
        // Matrix build job never logs into Azure or signs Windows.
        assert.lengthOf(uses(workflow.jobs["build"], "azure/login"), 0);
      }),
  );

  it.effect(
    "checks exact candidate identity and event-driven refusal in signed-acceptance.ps1",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const script = yield* fileSystem.readFileString(
          path.resolve(
            import.meta.dirname,
            "..",
            "apps",
            "desktop",
            "trial",
            "signed-acceptance.ps1",
          ),
        );
        // Prefix matching (`-like "$CandidateVersion*"`) falsely accepts 0.1.15-nightly.* as 0.1.15.
        assert.notInclude(script, '-like "$CandidateVersion*"');
        assert.notInclude(script, '-notlike "$CandidateVersion*"');
        assert.notInclude(script, "Start-Sleep -Seconds 30");
        assert.include(script, "scripts\\check-windows-acceptance.ts");
        assert.include(script, "Capture-CandidateReference");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps desktop-update-trial.yml dry run isolated, unuploaded, unattested, secret-free and cleaned up",
    () =>
      Effect.gen(function* () {
        const trial = yield* readWorkflowFile("desktop-update-trial.yml");
        assert.deepStrictEqual(Object.keys(trial.on).sort(), [
          "pull_request",
          "workflow_call",
          "workflow_dispatch",
        ]);
        assert.deepStrictEqual(trial.permissions, { contents: "read" });
        const win = trial.jobs["windows"];
        assert.strictEqual(
          win?.if,
          "github.event_name != 'pull_request' || !github.event.pull_request.draft",
        );
        assert.isUndefined(win?.environment);
        assert.isUndefined(win?.permissions);
        assert.lengthOf(uses(win, "azure/login"), 0);
        assert.lengthOf(uses(win, "actions/attest-build-provenance"), 0);
        assert.notInclude(textOf(win), "secrets.");
        assert.notInclude(textOf(win), "AZURE_");
        assert.notInclude(textOf(win), "lazurio-app-windows-signing");
        // Only the pre-existing unsigned N/N+1 artifact upload exists, and it runs BEFORE the dry run.
        const uploads = uses(win, "actions/upload-artifact");
        assert.lengthOf(uploads, 1);
        assert.strictEqual(uploads[0]?.with?.["name"], "lazurio-app-windows-trial");
        const names = (win?.steps ?? []).map((step) => step.name ?? step.uses ?? "");
        const uploadIndex = names.findIndex((name) => name.startsWith("actions/upload-artifact@"));
        const loaderIndex = names.indexOf("Verify pinned TrustedSigning loader isolation");
        const dryRunIndex = names.indexOf(
          "Dry run of signed acceptance (ephemeral test certificate)",
        );
        assert.isAbove(loaderIndex, uploadIndex);
        assert.isAbove(dryRunIndex, loaderIndex);
        const dryRunStep = (win?.steps ?? [])[dryRunIndex];
        const dryRunText = stepText(dryRunStep);
        assert.include(dryRunText, "signed-acceptance.ps1");
        assert.include(dryRunText, "CN=Lazurio CI Trial Ephemeral Signer");
        assert.include(dryRunText, "finally");
        assert.include(dryRunText, "Remove-Item -LiteralPath $trialRoot");
      }),
  );
});
