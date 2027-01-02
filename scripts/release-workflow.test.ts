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
  readonly id?: string;
  readonly run?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly uses?: string;
  readonly name?: string;
  readonly if?: string;
  readonly with?: Readonly<Record<string, unknown>>;
}

interface Job {
  readonly "runs-on"?: string;
  readonly outputs?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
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

  it.effect("notarizes each stable Mac image separately and keeps the ZIP as the update", () =>
    Effect.gen(function* () {
      const steps = (yield* readWorkflow).jobs["build"]?.steps ?? [];
      const pack = steps.find((step) => step.name === "Package")?.run ?? "";
      const collect = steps.find((step) => step.name === "Collect the release files")?.run ?? "";
      const stable = pack.slice(
        pack.indexOf('image=""'),
        pack.indexOf('if [[ "${{ runner.os }}" == "macOS"'),
      );
      assert.include(stable, '"$CHANNEL" == stable');
      assert.include(stable, '[[ "$SIGN_MAC" == true ]] ||');
      for (const arch of ["arm64", "x64"]) {
        assert.include(stable, `mac-${arch}) image="release/Lazurio-App-$VERSION-${arch}.dmg"`);
      }
      // A nightly still gets its original feed and can use the ad hoc fallback.
      assert.include(pack, 'if [[ "$CHANNEL" == "nightly" ]]; then feed_channel=nightly; fi');
      assert.include(pack, "sign=(-c.mac.identity=- -c.mac.hardenedRuntime=false)");
      assert.include(pack, "sign=(-c.mac.notarize=true -c.extraMetadata.macSelfUpdate=true)");
      assert.match(
        pack,
        /if \[\[ -n "\$image" \]\]; then[^]*?sign\+=\(-c\.dmg\.sign=true -c\.dmg\.writeUpdateInfo=false\)\s+fi/u,
      );
      const finish = pack.slice(pack.indexOf("pnpm exec electron-builder"));
      assert.include(finish, 'if [[ -n "$image" ]]; then');
      assert.include(finish, '! -e "$image.blockmap"');
      assert.include(finish, 'zip="${image%.dmg}-mac.zip"');
      assert.include(finish, '[[ -s "$zip" && -s "$zip.blockmap" ]]');
      assert.include(finish, '[[ "$manifest" != *.dmg* && "$manifest" == *"${zip##*/}"* ]]');
      const submit = finish.indexOf('xcrun notarytool submit "$image"');
      const accept = finish.indexOf('length == 1 and .[0].status == "Accepted"');
      assert.isAbove(submit, 0);
      assert.isAbove(accept, submit);
      assert.isAbove(finish.indexOf('xcrun stapler staple "$image"'), accept);
      assert.include(
        collect,
        'cmp "Lazurio-App-$VERSION-${arch#mac-}.dmg" "../release-files/Lazurio-App-${arch#mac-}.dmg"',
      );
    }),
  );

  it.effect("checks the stapled image and the app inside it before the launch check", () =>
    Effect.gen(function* () {
      const steps = (yield* readWorkflow).jobs["build"]?.steps ?? [];
      const run = steps.find((step) => step.name === "Signature")?.run ?? "";
      const app = run.slice(run.indexOf("check_app()"), run.indexOf("cdhash()"));
      const image = run.slice(run.indexOf("verify_image()"), run.indexOf('if [[ "$SIGNED_MAC"'));
      for (const check of [app, image]) {
        assert.include(check, "Authority=Developer ID Application: ");
        assert.include(check, "TeamIdentifier=$APPLE_TEAM_ID");
        assert.include(check, "Timestamp=.");
        assert.include(check, "xcrun stapler validate");
      }
      assert.include(app, '[[ "$bundle" == io.lazurio.app ]]');
      assert.include(app, "codesign --verify --deep --strict");
      assert.include(app, "spctl --assess --type execute");
      assert.include(image, 'codesign --verify --strict "$image"');
      assert.include(
        image,
        'spctl --assess --type open --context context:primary-signature "$image"',
      );
      let last = -1;
      for (const action of [
        'check_app "$app"',
        'if [[ "$CHANNEL" == stable ]]; then',
        'verify_image "$dmg"',
        "hdiutil attach -readonly",
        'check_app "$mount/Lazurio App.app"',
        'if [[ "$CHANNEL" == stable ]]; then',
        'lipo -archs "$mount/Lazurio App.app/Contents/MacOS/Lazurio App"',
        '"$shipped" == "$checked"',
        '"$shown" == "$VERSION"',
        "trial/launch-check-macos.sh",
      ]) {
        const next = run.indexOf(action, last + 1);
        assert.isAbove(next, last, action);
        last = next;
      }
    }),
  );

  it.effect("matches the Mac artifact names to the CPU names reported by lipo", () =>
    Effect.gen(function* () {
      const steps = (yield* readWorkflow).jobs["build"]?.steps ?? [];
      const run = steps.find((step) => step.name === "Signature")?.run ?? "";
      assert.include(run, 'case "${{ matrix.name }}:$actual" in');
      assert.include(run, "mac-arm64:arm64|mac-x64:x86_64) ;;");
      assert.include(run, '*) echo "Unexpected architecture"; exit 1 ;;');
    }),
  );

  it.effect("canonicalizes the synthetic loader directory before creating both module paths", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const loader = yield* fs.readFileString(
        path.join(import.meta.dirname, "verify-trusted-signing-loader.ts"),
      );
      const temp = loader.indexOf(
        "const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())",
      );
      assert.isAbove(temp, loader.indexOf("return yield* checkImport(pwsh, verified, {})"));
      assert.isAbove(loader.indexOf("const decoyModulesRoot = path.join(tmp"), temp);
      assert.isAbove(loader.indexOf("const pinnedDir = path.join("), temp);
      assert.include(loader, "result.stdout.toLowerCase() !== expected.toLowerCase()");
      assert.include(loader, "VERIFIED:${version}:${root}");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("selects the exact installer named by the tag and checks the installed source", () =>
    Effect.gen(function* () {
      const verify = (yield* readWorkflow).jobs["verify-windows-stable"];
      const run =
        verify?.steps?.find((step) => step.name === "Isolated acceptance of the candidate")?.run ??
        "";
      assert.include(run, '$installer = "Lazurio-App-Setup-$($Tag.Substring(1)).exe"');
      assert.include(run, "gh release download $Tag --pattern $installer --dir $dir");
      assert.include(run, "Get-Item -LiteralPath (Join-Path $dir $installer)");
      assert.notInclude(run, "Lazurio-App-Setup-*.exe");
      // 0.1.15 is the first stable that enforces the publisher's signature on updates.
      // Acceptance from the older unsigned stable would miss that installed-user path.
      assert.include(run, "$stable = Get-Installer 'v0.1.15'");
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const script = yield* fs.readFileString(
        path.resolve(import.meta.dirname, "../apps/desktop/trial/signed-acceptance.ps1"),
      );
      assert.include(
        script,
        "ACCEPTANCE_INSTALLER_NAME = [System.IO.Path]::GetFileName($Installer)",
      );
      assert.include(script, "$before = Read-AsarVersion $exe $From");
      assert.include(script, "Test-UpdateToCandidate $Stable");
      assert.include(script, "Test-UpdateToCandidate $nightly");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "clears and checks the cache after NSIS installs each case, preserving a pending update on restart",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const script = yield* fs.readFileString(
          path.resolve(import.meta.dirname, "../apps/desktop/trial/signed-acceptance.ps1"),
        );
        const cleanup = script.slice(
          script.indexOf("function Clear-TrialPath"),
          script.indexOf("function Install-App"),
        );
        assert.include(cleanup, "Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop");
        assert.match(
          cleanup,
          /Remove-Item[^]*Test-Path -LiteralPath \$Path -ErrorAction Stop\) \{ throw/u,
        );
        const uninstall = script.slice(
          script.indexOf("function Uninstall-App"),
          script.indexOf("function Set-LoopbackFeed"),
        );
        assert.include(uninstall, "Clear-TrialPath $data");
        assert.include(uninstall, "Clear-TrialPath $cache");
        assert.notInclude(uninstall, "SilentlyContinue");
        const install = script.slice(
          script.indexOf("function Install-App"),
          script.indexOf("function Quit-InstalledApp"),
        );
        assert.isAbove(install.indexOf("Clear-TrialPath $cache"), install.indexOf("Start-Process"));
        assert.include(cleanup, "updater cache is empty");
        assert.include(
          cleanup,
          "Get-ChildItem -LiteralPath $cache -Recurse -Force -File -ErrorAction Stop",
        );
        assert.include(script, "Assert-EmptyUpdaterCache 'candidate-clean'");
        const update = script.slice(
          script.indexOf("function Test-UpdateToCandidate"),
          script.indexOf("function Test-Refusal("),
        );
        assert.notInclude(update, "Clear-TrialPath $cache");
        assert.match(update, /Assert-EmptyUpdaterCache \$Name\s+\$app = Start-App/u);
        const refusal = script.slice(script.indexOf("function Test-Refusal("));
        assert.match(
          refusal,
          /Install-App \$Candidate[^]*Assert-EmptyUpdaterCache \$Name\s+\$app = Start-App[^]*Assert-EmptyUpdaterCache "\$Name-start"\s+\$restart = Start-App/u,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("imports the original pinned module only on a separate unsigned PR runner", () =>
    Effect.gen(function* () {
      const trial = yield* readWorkflowFile("desktop-update-trial.yml");
      const job = trial.jobs["trusted-signing-import"];
      assert.strictEqual(
        job?.if,
        "github.event_name == 'pull_request' && !github.event.pull_request.draft",
      );
      assert.strictEqual(job?.["runs-on"], "windows-2025");
      assert.isUndefined(job?.environment);
      assert.isUndefined(job?.permissions);
      assert.isUndefined(job?.needs);
      assert.deepStrictEqual(trial.permissions, { contents: "read" });
      assert.strictEqual(uses(job, "actions/checkout")[0]?.with?.["persist-credentials"], false);
      assert.strictEqual(
        uses(job, "actions/setup-node")[0]?.with?.["package-manager-cache"],
        false,
      );
      assert.deepStrictEqual(
        (job?.steps ?? []).flatMap((step) => (step.run ? [step.run] : [])),
        [
          "pnpm --filter '@lazurio/app-scripts...' install --frozen-lockfile --ignore-scripts",
          "node scripts/prepare-trusted-signing.ts",
          "node scripts/verify-trusted-signing-loader.ts --prepared",
        ],
      );
      assert.notMatch(
        textOf(job),
        /secrets\.|azure|id-token|upload|attest|certificate|sign-windows-trusted|LOCAL_CACHE|actions\/cache/iu,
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

  it.effect(
    "requires the signing job's publisher binding before installation and again in Z1",
    () =>
      Effect.gen(function* () {
        const { jobs } = yield* readWorkflow;
        const build = jobs["build-windows-stable"];
        const verify = jobs["verify-windows-stable"];
        assert.notInclude(textOf(verify), "AZURE_");
        const check = build?.steps?.find((step) => step.id === "signatures");
        assert.strictEqual(
          check?.env?.["AZURE_SIGNING_PUBLISHER"],
          "${{ vars.AZURE_SIGNING_PUBLISHER }}",
        );
        assert.include(check?.run ?? "", "check-windows-signatures.ts");
        assert.strictEqual(
          build?.outputs?.["publisher"],
          "${{ steps.signatures.outputs.publisher }}",
        );
        assert.strictEqual(
          verify?.env?.["WINDOWS_PUBLISHER_BINDING"],
          "${{ needs.build-windows-stable.outputs.publisher }}",
        );
        const install =
          verify?.steps?.find((step) => step.run?.includes("Start-Process"))?.run ?? "";
        const gate = install.indexOf("node scripts/check-windows-signatures.ts");
        assert.isAbove(gate, install.indexOf("Get-AuthenticodeSignature"));
        assert.include(install.slice(0, gate), "Get-AuthenticodeSignature");
        assert.include(install.slice(0, gate), "WINDOWS_STAGE = 'installer'");
        assert.isBelow(gate, install.indexOf("Start-Process"));
        assert.include(
          install.slice(gate, install.indexOf("Start-Process")),
          "if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
        );
        const installed =
          verify?.steps?.find((step) => step.name === "Signatures of the installed copy")?.run ??
          "";
        assert.include(installed, "WINDOWS_STAGE = 'installed'");
        assert.include(installed, "node scripts/check-windows-signatures.ts");
      }),
  );

  it.effect("keeps both Windows tar paths local and tests the actual seal and open steps", () =>
    Effect.gen(function* () {
      const { jobs } = yield* readWorkflow;
      const trial = yield* readWorkflowFile("desktop-update-trial.yml");
      const windows = trial.jobs["windows"];
      assert.strictEqual(windows?.["runs-on"], "windows-2025");
      const probe = windows?.steps?.find(
        (step) => step.name === "Round-trip the sealed Windows files",
      );
      assert.strictEqual(probe?.if, "github.event_name == 'pull_request'");
      for (const [job, name, mode] of [
        ["build-windows-stable", "Seal the Windows files", "-cf"],
        ["verify-windows-stable", "Open the sealed files", "-xf"],
      ] as const) {
        const run = jobs[job]?.steps?.find((step) => step.name === name)?.run ?? "";
        assert.include(run, `tar --force-local ${mode} "$RUNNER_TEMP/windows.tar"`);
        assert.include(probe?.run ?? "", `step ${job} '${name}'`);
      }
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
    "checks hidden executables recursively and stops on enumeration or signature errors",
    () =>
      Effect.gen(function* () {
        const { jobs } = yield* readWorkflow;
        for (const job of ["build-windows-stable", "verify-windows-stable"]) {
          const run =
            jobs[job]?.steps?.find((step) => step.name?.startsWith("Signatures "))?.run ?? "";
          assert.include(run, "-Recurse -Force -File -Filter *.exe -ErrorAction Stop");
          assert.include(run, "$files | ForEach-Object");
          assert.include(
            run,
            "Get-AuthenticodeSignature -LiteralPath $_.FullName -ErrorAction Stop",
          );
          assert.include(run, "check-windows-signatures.ts");
        }
      }),
  );

  it.effect(
    "limits trial cleanup to the run's certificate and key, even after partial creation",
    () =>
      Effect.gen(function* () {
        const workflow = yield* readWorkflowFile("desktop-update-trial.yml");
        const run =
          workflow.jobs["windows"]?.steps?.find((step) =>
            step.name?.startsWith("Dry run of signed"),
          )?.run ?? "";
        const cleanup = run.slice(run.indexOf("} finally {"));
        assert.include(run, "[guid]::NewGuid()");
        assert.include(run, "-Container $keyName");
        assert.include(run, "-FriendlyName $keyName");
        assert.include(cleanup, "$_.FriendlyName -ceq $keyName");
        assert.notInclude(cleanup, "SilentlyContinue");
        assert.notInclude(cleanup, "Where-Object { $_.Subject");
        assert.include(
          cleanup,
          "Remove-Item -LiteralPath $myPath -DeleteKey -Force -ErrorAction Stop",
        );
        assert.include(cleanup, "Remove-Item -LiteralPath $rootPath -Force -ErrorAction Stop");
        assert.notInclude(cleanup, "$rootPath -DeleteKey");
        assert.include(
          cleanup,
          "[System.Security.Cryptography.CngKey]::Exists($keyName, $provider)",
        );
        for (const path of ["$rootPath", "$myPath", "$trialRoot"]) {
          assert.include(cleanup, "Test-Path -LiteralPath " + path);
        }
        assert.isAtLeast(cleanup.split("catch {").length - 1, 4);
        assert.isAbove(
          cleanup.indexOf("if ($failures.Count"),
          cleanup.indexOf("Remove-Item -LiteralPath $trialRoot"),
        );
      }),
  );

  it.effect(
    "keeps checker output, process logs and publisher information out of trial diagnostics",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const script = yield* fs.readFileString(
          path.resolve(import.meta.dirname, "../apps/desktop/trial/signed-acceptance.ps1"),
        );
        assert.notInclude(script, "Get-Content -LiteralPath $file | Write-Host");
        assert.notInclude(script, "throw ($output");
        assert.notInclude(script, "| Write-Host");
        assert.notMatch(
          script,
          /(?:Write-Host|throw).*\$(?:script:expectedPublisher|before\b|output)/iu,
        );
        assert.include(script, "$EnvVars.ACCEPTANCE_MODE");
        assert.include(script, "exit code $code");
        assert.include(script, "Timed out waiting");
        assert.include(script, "-RedirectStandardError $feedErr");
        const cli = yield* fs.readFileString(
          path.resolve(import.meta.dirname, "check-windows-acceptance.ts"),
        );
        assert.notInclude(cli, "Console.log(publisher)");
      }).pipe(Effect.provide(NodeServices.layer)),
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
        for (const check of ["Test-RefusalLogs", "Assert-RefusalLogs"]) {
          assert.include(script, check + ' $Name "$Name-n" $exe $app.Id');
          assert.include(script, check + ' $Name "$Name-start" $exe $restart.Id');
        }
        assert.lengthOf(script.match(/ACCEPTANCE_EXPECTED_PID = \$ExpectedPid/gu) ?? [], 2);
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
        const install = (win?.steps ?? []).findIndex(
          (step) => step.run?.trim() === "pnpm install --frozen-lockfile",
        );
        assert.isAtLeast(install, 0);
        const probe = (win?.steps ?? [])[install + 1];
        assert.strictEqual(probe?.name, "Verify trial signing hook");
        assert.strictEqual(probe?.env?.["TRIAL_MODE"], "hook");
        assert.include(probe?.run ?? "", "scripts/check-trial-hook.ts");
        assert.include(probe?.run ?? "", "Get-AuthenticodeSignature -LiteralPath $sample");
        assert.include(
          probe?.run ?? "",
          "$signature.SignerCertificate.Thumbprint -cne $thumbprint",
        );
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
