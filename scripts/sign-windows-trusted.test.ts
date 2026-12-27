import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  TRUSTED_SIGNING_GUID,
  TRUSTED_SIGNING_ROOT_MODULE,
} from "./lib/windows-trusted-signing.ts";
import { signWithPinnedTrustedSigning } from "../apps/desktop/scripts/sign-windows-trusted.ts";

const makeManifest = (version: string): string =>
  [
    "@{",
    `  RootModule = "${TRUSTED_SIGNING_ROOT_MODULE}"`,
    `  ModuleVersion = "${version}"`,
    `  GUID = "${TRUSTED_SIGNING_GUID}"`,
    "}",
    "",
  ].join("\n");

describe("sign-windows-trusted", () => {
  it.effect("rejects a relative path or a different manifest before opening any module", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      for (const manifest of [
        "TrustedSigning.psd1",
        path.resolve("Other.psd1"),
        path.resolve("[other]", "TrustedSigning.psd1"),
      ]) {
        const provider = ConfigProvider.fromEnv({
          env: {
            LAZURIO_APP_TRUSTED_SIGNING_MANIFEST: manifest,
            LAZURIO_APP_TRUSTED_SIGNING_DEPS_DIR: path.resolve("deps"),
            AZURE_SIGNING_ENDPOINT: "https://example.invalid",
            AZURE_SIGNING_ACCOUNT: "acct",
            AZURE_SIGNING_PROFILE: "prof",
          },
        });
        const error = yield* Effect.flip(
          signWithPinnedTrustedSigning("app.exe").pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, provider),
          ),
        );
        assert.strictEqual(error._tag, "InvalidPinnedModule");
        assert.include(error.message, "absolute path to TrustedSigning.psd1");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails closed before spawning pwsh when manifest version is 0.5.9 instead of 0.5.8",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped();
        const manifest = path.join(tmp, "TrustedSigning.psd1");
        yield* fs.writeFileString(manifest, makeManifest("0.5.9"));
        const marker = path.join(tmp, "spawned");
        const fakePwsh = path.join(tmp, "fake-pwsh.sh");
        yield* fs.writeFileString(fakePwsh, `#!/bin/sh\ntouch "${marker}"\nexit 0\n`);
        yield* fs.chmod(fakePwsh, 0o755);

        const provider = ConfigProvider.fromEnv({
          env: {
            LAZURIO_APP_TRUSTED_SIGNING_MANIFEST: manifest,
            LAZURIO_APP_TRUSTED_SIGNING_DEPS_DIR: path.join(tmp, "deps"),
            AZURE_SIGNING_ENDPOINT: "https://example.invalid",
            AZURE_SIGNING_ACCOUNT: "acct",
            AZURE_SIGNING_PROFILE: "prof",
            LAZURIO_APP_PWSH: fakePwsh,
          },
        });
        const error = yield* Effect.flip(
          signWithPinnedTrustedSigning(path.join(tmp, "app.exe")).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, provider),
          ),
        );
        assert.strictEqual(error._tag, "InvalidPinnedModule");
        assert.isFalse(yield* fs.exists(marker), "pwsh must not be spawned on wrong version");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
