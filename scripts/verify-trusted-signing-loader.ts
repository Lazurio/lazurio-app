// Offline Windows CI check (desktop-update-trial.yml) proving pinned TrustedSigning isolation on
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
  PINNED_TRUSTED_SIGNING_SCRIPT,
  TRUSTED_SIGNING_GUID,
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

const runPwsh = Effect.fn("verifyTrustedSigningLoader.runPwsh")(function* (
  pwsh: string,
  env: Readonly<Record<string, string>>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      pwsh,
      ["-NoProfile", "-NonInteractive", "-Command", PINNED_TRUSTED_SIGNING_SCRIPT],
      {
        extendEnv: true,
        env: { ...env },
        stderr: "pipe",
      },
    ),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      child.stdout.pipe(
        Stream.decodeText(),
        Stream.runFold(
          () => "",
          (acc, chunk) => acc + chunk,
        ),
      ),
      child.stderr.pipe(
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
  return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode };
}, Effect.scoped);

const program = Effect.scoped(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const pwsh = yield* Config.String("LAZURIO_APP_PWSH").pipe(Config.withDefault("pwsh"));
    const existingModulePath = yield* Config.String("PSModulePath").pipe(Config.withDefault(""));
    const tmp = yield* fs.makeTempDirectoryScoped();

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
    const good = yield* runPwsh(pwsh, {
      PSModulePath: poisonedModulePath,
      LAZURIO_SIGN_MODE: "verify-load-only",
      LAZURIO_SIGN_MANIFEST: pinnedManifest,
      LAZURIO_SIGN_VERSION: PINNED_TRUSTED_SIGNING_MODULE.version,
    });
    const expectedLine = `VERIFIED:${PINNED_TRUSTED_SIGNING_MODULE.version}:${pinnedRoot}`;
    if (good.exitCode !== 0 || good.stdout.toLowerCase() !== expectedLine.toLowerCase()) {
      return yield* new LoaderCheckFailed({
        reason: `expected "${expectedLine}" (exit 0), got exit ${good.exitCode}, stdout="${good.stdout}", stderr="${good.stderr}"`,
      });
    }
    yield* Effect.logInfo(
      `pwsh loaded only pinned ${PINNED_TRUSTED_SIGNING_MODULE.version} while decoy 0.5.9 was on PSModulePath`,
    );

    // Case B: pointing LAZURIO_SIGN_MANIFEST at the 0.5.9 manifest fails closed.
    const wrongVersion = yield* runPwsh(pwsh, {
      PSModulePath: poisonedModulePath,
      LAZURIO_SIGN_MODE: "verify-load-only",
      LAZURIO_SIGN_MANIFEST: path.join(decoyDir, "TrustedSigning.psd1"),
      LAZURIO_SIGN_VERSION: PINNED_TRUSTED_SIGNING_MODULE.version,
    });
    if (wrongVersion.exitCode === 0) {
      return yield* new LoaderCheckFailed({
        reason: `expected wrong version 0.5.9 manifest to fail, but got exit 0 (${wrongVersion.stdout})`,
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
