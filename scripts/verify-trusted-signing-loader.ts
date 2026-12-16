// With --prepared, recheck and import the original module without a signing command.
// Otherwise run the offline Windows CI check (desktop-update-trial.yml) proving pinned TrustedSigning isolation on
// real pwsh: loads only pinned 0.5.8 despite a decoy 0.5.9 on PSModulePath, rejects a 0.5.9
// manifest, and rejects a corrupted archive before extraction.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  extractVerifiedPackage,
  PINNED_TRUSTED_SIGNING_MODULE,
  PINNED_TRUSTED_SIGNING_PROBE,
  TRUSTED_SIGNING_GUID,
  verifySigningManifest,
  verifyInstalledDependencies,
} from "./lib/windows-trusted-signing.ts";

class LoaderCheckFailed extends Schema.TaggedError<LoaderCheckFailed>()("LoaderCheckFailed", {
  reason: Schema.String,
}) {
  override get message(): string {
    return `pinned TrustedSigning loader check failed: ${this.reason}`;
  }
}

const makeSyntheticManifest = (version: string): string =>
  [
    "@{",
    '  RootModule = "TrustedSigning.psm1"',
    `  ModuleVersion = "${version}"`,
    `  GUID = "${TRUSTED_SIGNING_GUID}"`,
    '  FunctionsToExport = @("Invoke-TrustedSigning")',
    "}",
    "",
  ].join("\n");

const prepared = process.argv.includes("--prepared");

const runPwsh = Effect.fn("verifyTrustedSigningLoader.runPwsh")(function* (
  pwsh: string,
  env: Readonly<Record<string, string>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      pwsh,
      ["-NoProfile", "-NonInteractive", "-Command", PINNED_TRUSTED_SIGNING_PROBE],
      {
        extendEnv: true,
        env: { ...env },
        stderr: prepared ? "inherit" : "ignore",
      },
    ),
  );
  const [stdout, exitCode] = yield* Effect.all(
    [
      child.stdout.pipe(
        Stream.decodeText(),
        Stream.runFold(
          () => "",
          (acc, chunk) => acc + chunk,
        ),
      ),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  );
  return { stdout: stdout.trim(), exitCode };
}, Effect.scoped);

const checkImport = Effect.fn("verifyTrustedSigningLoader.checkImport")(function* (
  pwsh: string,
  manifest: string,
  env: Readonly<Record<string, string>>,
) {
  const path = yield* Path.Path;
  const root = path.join(path.dirname(manifest), PINNED_TRUSTED_SIGNING_MODULE.rootModule);
  const version = PINNED_TRUSTED_SIGNING_MODULE.version;
  const result = yield* runPwsh(pwsh, {
    ...env,
    LAZURIO_SIGN_MANIFEST: manifest,
    LAZURIO_SIGN_VERSION: version,
  });
  const expected = `VERIFIED:${version}:${root}`;
  if (result.exitCode !== 0 || result.stdout.toLowerCase() !== expected.toLowerCase()) {
    const metadata =
      result.stdout === ""
        ? "absent"
        : result.stdout.startsWith(`VERIFIED:${version}:`)
          ? "unexpected path or extra output"
          : "unexpected format or version";
    return yield* new LoaderCheckFailed({
      reason: `pinned module verification failed (exit code ${result.exitCode}, metadata ${metadata})`,
    });
  }
  yield* Effect.logInfo(
    `Verified TrustedSigning ${version} at ${root} and its Invoke-TrustedSigning export`,
  );
});

const program = Effect.scoped(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const pwsh = yield* Config.String("LAZURIO_APP_PWSH").pipe(Config.withDefault("pwsh"));
    if (prepared) {
      const manifest = yield* Config.String("LAZURIO_APP_TRUSTED_SIGNING_MANIFEST");
      const depsRoot = yield* Config.String("LAZURIO_APP_TRUSTED_SIGNING_DEPS_DIR");
      const verified = yield* verifySigningManifest(manifest);
      yield* verifyInstalledDependencies(depsRoot);
      return yield* checkImport(pwsh, verified, {});
    }
    const existingModulePath = yield* Config.String("PSModulePath").pipe(Config.withDefault(""));
    // Windows TEMP may use an 8.3 alias. Give both the fixture and PowerShell the same
    // canonical directory before comparing the complete module path.
    const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());

    // 1. Place a decoy TrustedSigning 0.5.9 first on PSModulePath.
    const decoyModulesRoot = path.join(tmp, "decoy-psmodules");
    const decoyDir = path.join(decoyModulesRoot, "TrustedSigning", "0.5.9");
    yield* fs.makeDirectory(decoyDir, { recursive: true });
    yield* fs.writeFileString(
      path.join(decoyDir, "TrustedSigning.psd1"),
      makeSyntheticManifest("0.5.9"),
    );
    yield* fs.writeFileString(
      path.join(decoyDir, "TrustedSigning.psm1"),
      "function Invoke-TrustedSigning { throw 'decoy 0.5.9 must never load' }\n",
    );

    // 2. Place a synthetic pinned 0.5.8 outside PSModulePath.
    const pinnedDir = path.join(
      tmp,
      "pinned",
      "TrustedSigning",
      PINNED_TRUSTED_SIGNING_MODULE.version,
    );
    yield* fs.makeDirectory(pinnedDir, { recursive: true });
    const pinnedManifest = path.join(pinnedDir, "TrustedSigning.psd1");
    const pinnedRoot = path.join(pinnedDir, "TrustedSigning.psm1");
    yield* fs.writeFileString(
      pinnedManifest,
      makeSyntheticManifest(PINNED_TRUSTED_SIGNING_MODULE.version),
    );
    yield* fs.writeFileString(
      pinnedRoot,
      "function Invoke-TrustedSigning { Write-Output 'pinned-0.5.8' }\n",
    );

    const poisonedModulePath =
      existingModulePath === ""
        ? decoyModulesRoot
        : `${decoyModulesRoot}${path.sep === "\\" ? ";" : ":"}${existingModulePath}`;

    // Case A: pinned 0.5.8 loads from pinnedDir even with decoy 0.5.9 first on PSModulePath.
    yield* checkImport(pwsh, pinnedManifest, { PSModulePath: poisonedModulePath });

    // The right manifest and version without the actual function must also fail.
    yield* fs.writeFileString(pinnedRoot, "# No exported function\n");
    const missingExport = yield* runPwsh(pwsh, {
      PSModulePath: poisonedModulePath,
      LAZURIO_SIGN_MANIFEST: pinnedManifest,
      LAZURIO_SIGN_VERSION: PINNED_TRUSTED_SIGNING_MODULE.version,
    });
    if (missingExport.exitCode === 0) {
      return yield* new LoaderCheckFailed({ reason: "missing function accepted" });
    }

    // Case B: pointing LAZURIO_SIGN_MANIFEST at the 0.5.9 manifest fails closed.
    const wrongVersion = yield* runPwsh(pwsh, {
      PSModulePath: poisonedModulePath,
      LAZURIO_SIGN_MANIFEST: path.join(decoyDir, "TrustedSigning.psd1"),
      LAZURIO_SIGN_VERSION: PINNED_TRUSTED_SIGNING_MODULE.version,
    });
    if (wrongVersion.exitCode === 0) {
      return yield* new LoaderCheckFailed({
        reason: "wrong version 0.5.9 manifest was accepted (exit code 0)",
      });
    }
    yield* Effect.logInfo("pwsh refused a TrustedSigning 0.5.9 manifest as expected");

    // Case C: corrupted archive fails SHA-256 verification before anything is extracted.
    const badDir = path.join(tmp, "corrupted-out");
    const mismatch = yield* extractVerifiedPackage(
      PINNED_TRUSTED_SIGNING_MODULE,
      new TextEncoder().encode("corrupted nupkg bytes"),
      badDir,
    ).pipe(Effect.flip);
    if (mismatch._tag !== "PackageDigestMismatch" || (yield* fs.exists(badDir))) {
      return yield* new LoaderCheckFailed({
        reason: `expected PackageDigestMismatch without extraction, got ${mismatch._tag}`,
      });
    }
    yield* Effect.logInfo("extractVerifiedPackage refused a corrupted archive before extraction");
  }),
);

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
