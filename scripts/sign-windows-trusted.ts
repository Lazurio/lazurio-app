// Custom electron-builder `win.signtoolOptions.sign` hook (electron-builder.windows-signing.yml).
// Replaces WindowsSignAzureManager so `Install-Module -MinimumVersion 0.5.0 -Force` never runs:
// re-verifies pinned TrustedSigning 0.5.8 and its NuGet deps, then runs Invoke-TrustedSigning with
// `$PSModuleAutoloadingPreference = 'None'` and `-LiteralPath -RequiredVersion 0.5.8`.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  PINNED_TRUSTED_SIGNING_MODULE,
  PINNED_TRUSTED_SIGNING_SCRIPT,
  verifyInstalledDependencies,
  verifyInstalledModule,
} from "./lib/windows-trusted-signing.ts";

export class PinnedSigningFailed extends Schema.TaggedError<PinnedSigningFailed>()(
  "PinnedSigningFailed",
  {
    file: Schema.String,
    exitCode: Schema.Number,
  },
) {
  override get message(): string {
    return `pinned TrustedSigning exited with code ${this.exitCode} signing ${this.file}`;
  }
}

export const signWithPinnedTrustedSigning = Effect.fn("signWithPinnedTrustedSigning")(function* (
  file: string,
) {
  const path = yield* Path.Path;
  const manifestPath = yield* Config.String("LAZURIO_APP_TRUSTED_SIGNING_MANIFEST");
  const endpoint = yield* Config.String("AZURE_SIGNING_ENDPOINT");
  const account = yield* Config.String("AZURE_SIGNING_ACCOUNT");
  const profile = yield* Config.String("AZURE_SIGNING_PROFILE");
  const depsRoot = yield* Config.String("LAZURIO_APP_TRUSTED_SIGNING_DEPS_DIR");
  const pwsh = yield* Config.String("LAZURIO_APP_PWSH").pipe(Config.withDefault("pwsh"));

  const verifiedManifest = yield* verifyInstalledModule(path.dirname(manifestPath));
  yield* verifyInstalledDependencies(depsRoot);

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      pwsh,
      ["-NoProfile", "-NonInteractive", "-Command", PINNED_TRUSTED_SIGNING_SCRIPT],
      {
        stdout: "inherit",
        stderr: "inherit",
        extendEnv: true,
        env: {
          LAZURIO_SIGN_MODE: "sign",
          LAZURIO_SIGN_MANIFEST: verifiedManifest,
          LAZURIO_SIGN_VERSION: PINNED_TRUSTED_SIGNING_MODULE.version,
          LAZURIO_SIGN_ENDPOINT: endpoint,
          LAZURIO_SIGN_ACCOUNT: account,
          LAZURIO_SIGN_PROFILE: profile,
          LAZURIO_SIGN_FILE: file,
        },
      },
    ),
  );
  const exitCode = Number(yield* child.exitCode);
  if (exitCode !== 0) {
    return yield* new PinnedSigningFailed({ file, exitCode });
  }
}, Effect.scoped);

export default function sign(configuration: { readonly path: string }): Promise<void> {
  return signWithPinnedTrustedSigning(configuration.path).pipe(
    Effect.provide(NodeServices.layer),
    Effect.runPromise,
  );
}
