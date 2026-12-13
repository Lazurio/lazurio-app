// Downloads (or reads from a local fixture cache in tests), verifies by SHA-256 before extraction,
// and installs pinned TrustedSigning 0.5.8 and its three runtime NuGet dependencies into isolated
// paths so build-windows-stable never runs `Install-Module -MinimumVersion 0.5.0 -Force` or any
// unverified runtime download (docs/signing.md, ADR 0001 point 5).
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import {
  dependencyInstallDir,
  extractVerifiedPackage,
  PINNED_TRUSTED_SIGNING_DEPS,
  PINNED_TRUSTED_SIGNING_MODULE,
  releaseAgeProblems,
  verifyInstalledDependencies,
  verifyInstalledModule,
  type PinnedPackage,
} from "./lib/windows-trusted-signing.ts";

class PinnedReleaseAgeError extends Schema.TaggedError<PinnedReleaseAgeError>()(
  "PinnedReleaseAgeError",
  { problems: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `pinned signing package age check failed:\n${this.problems.join("\n")}`;
  }
}

const fetchPackageBytes = Effect.fn("prepareTrustedSigning.fetchPackageBytes")(function* (
  pkg: PinnedPackage,
  localCacheDir: Option.Option<string>,
) {
  if (Option.isSome(localCacheDir)) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fs.readFile(path.join(localCacheDir.value, pkg.archiveFileName));
  }
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const response = yield* client.execute(HttpClientRequest.get(pkg.url));
  return new Uint8Array(yield* response.arrayBuffer);
});

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const moduleRoot = yield* Config.String("LAZURIO_APP_TRUSTED_SIGNING_DIR");
  const depsRoot = yield* Config.String("LAZURIO_APP_TRUSTED_SIGNING_DEPS_DIR");
  const localCacheDir = yield* Config.option(
    Config.String("LAZURIO_APP_TRUSTED_SIGNING_LOCAL_CACHE"),
  );
  const githubEnv = yield* Config.option(Config.String("GITHUB_ENV"));

  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const ageProblems = releaseAgeProblems(
    [PINNED_TRUSTED_SIGNING_MODULE, ...PINNED_TRUSTED_SIGNING_DEPS],
    nowMs,
  );
  if (ageProblems.length > 0) {
    return yield* new PinnedReleaseAgeError({ problems: [...ageProblems] });
  }

  const moduleDir = path.join(
    moduleRoot,
    PINNED_TRUSTED_SIGNING_MODULE.packageId,
    PINNED_TRUSTED_SIGNING_MODULE.version,
  );
  const moduleArchive = yield* fetchPackageBytes(PINNED_TRUSTED_SIGNING_MODULE, localCacheDir);
  yield* extractVerifiedPackage(PINNED_TRUSTED_SIGNING_MODULE, moduleArchive, moduleDir);
  const manifestPath = yield* verifyInstalledModule(moduleDir);
  yield* Effect.logInfo(
    `verified ${PINNED_TRUSTED_SIGNING_MODULE.packageId} ${PINNED_TRUSTED_SIGNING_MODULE.version} (sha256 ${PINNED_TRUSTED_SIGNING_MODULE.sha256})`,
  );

  // Replace any pre-existing dependencies directory so no unverified leftover remains.
  yield* fs.remove(depsRoot, { recursive: true, force: true }).pipe(Effect.ignore);
  for (const dep of PINNED_TRUSTED_SIGNING_DEPS) {
    const depDir = dependencyInstallDir(depsRoot, dep, (...parts) => path.join(...parts));
    const depArchive = yield* fetchPackageBytes(dep, localCacheDir);
    yield* extractVerifiedPackage(dep, depArchive, depDir);
    yield* Effect.logInfo(`verified ${dep.packageId} ${dep.version} (sha256 ${dep.sha256})`);
  }
  yield* verifyInstalledDependencies(depsRoot);

  if (Option.isSome(githubEnv)) {
    yield* fs.writeFileString(
      githubEnv.value,
      `LAZURIO_APP_TRUSTED_SIGNING_MANIFEST=${manifestPath}\nLAZURIO_APP_TRUSTED_SIGNING_DEPS_DIR=${depsRoot}\n`,
      { flag: "a" },
    );
  }
});

NodeRuntime.runMain(
  program.pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))),
);
