import * as NodeZlib from "node:zlib";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { load } from "js-yaml";

import {
  dependencyInstallDir,
  extractVerifiedPackage,
  manifestProblems,
  PINNED_TRUSTED_SIGNING_DEPS,
  PINNED_TRUSTED_SIGNING_MODULE,
  PINNED_TRUSTED_SIGNING_SCRIPT,
  PINNED_TRUSTED_SIGNING_PROBE,
  readZipEntries,
  releaseAgeProblems,
  sha256Hex,
  TRUSTED_SIGNING_GUID,
  TRUSTED_SIGNING_ROOT_MODULE,
  verifyInstalledDependencies,
  verifyInstalledModule,
  verifyPackageBytes,
  type PinnedDependencyPackage,
  type PinnedPackage,
} from "./windows-trusted-signing.ts";

// Minimal valid ZIP builder (Store=0 or Deflate=8) for self-contained offline tests.
const buildZip = (
  files: ReadonlyArray<{
    readonly entryPath: string;
    readonly content: Uint8Array;
    readonly deflate?: boolean;
  }>,
): Uint8Array => {
  const localParts: Array<Uint8Array> = [];
  const centralParts: Array<Uint8Array> = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = new TextEncoder().encode(file.entryPath);
    const method = file.deflate ? 8 : 0;
    const payload = file.deflate
      ? new Uint8Array(NodeZlib.deflateRawSync(file.content))
      : file.content;

    const local = new Uint8Array(30 + nameBytes.byteLength + payload.byteLength);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, payload.byteLength, true);
    lv.setUint32(22, file.content.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    local.set(nameBytes, 30);
    local.set(payload, 30 + nameBytes.byteLength);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, payload.byteLength, true);
    cv.setUint32(24, file.content.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.byteLength;
  }

  const cdSize = centralParts.reduce((sum, part) => sum + part.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = new Uint8Array(offset + cdSize + eocd.byteLength);
  let cursor = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    total.set(part, cursor);
    cursor += part.byteLength;
  }
  return total;
};

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

const makeManifest = (version: string, guid = TRUSTED_SIGNING_GUID): string =>
  [
    "@{",
    `  RootModule = "${TRUSTED_SIGNING_ROOT_MODULE}"`,
    `  ModuleVersion = "${version}"`,
    `  GUID = "${guid}"`,
    "}",
    "",
  ].join("\n");

class UnreadableYaml extends Schema.TaggedError<UnreadableYaml>()("UnreadableYaml", {}) {}

const readYamlConfig = (relativeFromRepo: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const text = yield* fs.readFileString(
      path.resolve(import.meta.dirname, "..", "..", ...relativeFromRepo.split("/")),
    );
    return yield* Effect.try({
      try: () => load(text) as Readonly<Record<string, unknown>>,
      catch: () => new UnreadableYaml(),
    });
  }).pipe(Effect.provide(NodeServices.layer));

describe("windows-trusted-signing", () => {
  it("pins TrustedSigning 0.5.8 and its three NuGet dependencies with HTTPS sources, 64-hex digests and ADR 0001 age >= 7 days", () => {
    const all: ReadonlyArray<PinnedPackage> = [
      PINNED_TRUSTED_SIGNING_MODULE,
      ...PINNED_TRUSTED_SIGNING_DEPS,
    ];
    for (const pkg of all) {
      assert.isTrue(pkg.url.startsWith("https://"), `${pkg.packageId} URL must use HTTPS`);
      assert.match(pkg.sha256, /^[0-9a-f]{64}$/u, `${pkg.packageId} sha256 must be 64 hex chars`);
    }
    for (const [file, digest] of Object.entries(PINNED_TRUSTED_SIGNING_MODULE.fileDigests)) {
      assert.match(digest, /^[0-9a-f]{64}$/u, `${file} sha256 must be 64 hex chars`);
    }
    for (const dep of PINNED_TRUSTED_SIGNING_DEPS) {
      assert.match(
        dep.requiredFileSha256,
        /^[0-9a-f]{64}$/u,
        `${dep.packageId} payload sha256 must be 64 hex chars`,
      );
    }
    const asOf = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-13T00:00:00Z"));
    assert.deepStrictEqual(releaseAgeProblems(all, asOf), []);
  });

  it("refuses a package younger than 7 days (ADR 0001 point 5)", () => {
    const asOf = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-13T00:00:00Z"));
    const young: PinnedPackage = {
      ...PINNED_TRUSTED_SIGNING_MODULE,
      version: "0.5.9",
      publishedAt: "2026-12-10T00:00:00Z",
    };
    const problems = releaseAgeProblems([young], asOf);
    assert.lengthOf(problems, 1);
    assert.include(problems[0] ?? "", "younger than 7 days");
  });

  it.effect(
    "verifies a valid archive, extracts Store and Deflate entries, and fails closed on a corrupted byte before extraction",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped();
        const psd1 = utf8(makeManifest("0.5.8"));
        const psm1 = utf8("function Invoke-TrustedSigning {}\n");
        const archive = buildZip([
          { entryPath: "TrustedSigning.psd1", content: psd1, deflate: false },
          { entryPath: "TrustedSigning.psm1", content: psm1, deflate: true },
        ]);
        const pkg: PinnedPackage = {
          packageId: "TrustedSigning",
          version: "0.5.8",
          publishedAt: "2025-07-11T18:24:13.223Z",
          url: "https://example.invalid/TrustedSigning.0.5.8.nupkg",
          sha256: sha256Hex(archive),
          archiveFileName: "TrustedSigning.0.5.8.nupkg",
        };

        const goodDir = path.join(tmp, "good");
        yield* extractVerifiedPackage(pkg, archive, goodDir);
        const verifiedManifest = yield* verifyInstalledModule(goodDir, {
          version: "0.5.8",
          guid: TRUSTED_SIGNING_GUID,
          rootModule: TRUSTED_SIGNING_ROOT_MODULE,
          fileDigests: {
            "TrustedSigning.psd1": sha256Hex(psd1),
            "TrustedSigning.psm1": sha256Hex(psm1),
          },
        });
        assert.strictEqual(verifiedManifest, path.join(goodDir, "TrustedSigning.psd1"));

        // Flip a single byte in the archive: must fail SHA-256 verification before extracting anything.
        const corrupted = new Uint8Array(archive);
        corrupted[corrupted.byteLength - 1] = (corrupted[corrupted.byteLength - 1] ?? 0) ^ 0xff;
        const badDir = path.join(tmp, "corrupted");
        const mismatch = yield* Effect.flip(extractVerifiedPackage(pkg, corrupted, badDir));
        assert.strictEqual(mismatch._tag, "PackageDigestMismatch");
        assert.isFalse(yield* fs.exists(badDir));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses Zip Slip archive entries even when the archive hash matches", () =>
    Effect.gen(function* () {
      const evil = buildZip([{ entryPath: "../escape.psm1", content: utf8("evil") }]);
      const error = yield* Effect.flip(readZipEntries("TrustedSigning", evil));
      assert.strictEqual(error._tag, "InvalidPackageArchive");
      assert.include(error.reason, "unsafe archive entry path");
    }),
  );

  it.effect(
    "refuses a different TrustedSigning version (0.5.9 / 0.5.0), wrong GUID, or tampered extracted module file",
    () =>
      Effect.gen(function* () {
        assert.isAbove(
          manifestProblems(makeManifest("0.5.9"), {
            version: "0.5.8",
            guid: TRUSTED_SIGNING_GUID,
            rootModule: TRUSTED_SIGNING_ROOT_MODULE,
          }).length,
          0,
        );
        assert.isAbove(
          manifestProblems(makeManifest("0.5.0"), {
            version: "0.5.8",
            guid: TRUSTED_SIGNING_GUID,
            rootModule: TRUSTED_SIGNING_ROOT_MODULE,
          }).length,
          0,
        );
        assert.isAbove(
          manifestProblems(makeManifest("0.5.8", "00000000-0000-0000-0000-000000000000"), {
            version: "0.5.8",
            guid: TRUSTED_SIGNING_GUID,
            rootModule: TRUSTED_SIGNING_ROOT_MODULE,
          }).length,
          0,
        );

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped();
        const psd1 = utf8(makeManifest("0.5.8"));
        const psm1 = utf8("function Invoke-TrustedSigning {}\n");
        yield* fs.writeFile(path.join(tmp, "TrustedSigning.psd1"), psd1);
        yield* fs.writeFile(path.join(tmp, "TrustedSigning.psm1"), utf8("tampered\n"));
        const tampered = yield* Effect.flip(
          verifyInstalledModule(tmp, {
            version: "0.5.8",
            guid: TRUSTED_SIGNING_GUID,
            rootModule: TRUSTED_SIGNING_ROOT_MODULE,
            fileDigests: {
              "TrustedSigning.psd1": sha256Hex(psd1),
              "TrustedSigning.psm1": sha256Hex(psm1),
            },
          }),
        );
        assert.strictEqual(tampered._tag, "InvalidPinnedModule");
        assert.include(tampered.message, "TrustedSigning.psm1 SHA-256 mismatch");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verifies installed runtime NuGet dependencies and fails when missing or modified",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped();
        const payload = utf8("fake-signtool");
        const dep: PinnedDependencyPackage = {
          packageId: "Microsoft.Windows.SDK.BuildTools",
          version: "10.0.26100.4188",
          publishedAt: "2025-05-19T16:55:46.090Z",
          url: "https://example.invalid/buildtools.nupkg",
          sha256: "a".repeat(64),
          archiveFileName: "buildtools.nupkg",
          requiredFile: "bin/10.0.26100.0/x64/signtool.exe",
          requiredFileSha256: sha256Hex(payload),
        };
        const installDir = dependencyInstallDir(tmp, dep, (...parts) => path.join(...parts));
        const payloadPath = path.join(installDir, ...dep.requiredFile.split("/"));

        const missing = yield* Effect.flip(verifyInstalledDependencies(tmp, [dep]));
        assert.strictEqual(missing._tag, "InvalidPinnedModule");
        assert.include(missing.message, "missing pinned dependency payload");

        yield* fs.makeDirectory(path.dirname(payloadPath), { recursive: true });
        yield* fs.writeFile(payloadPath, payload);
        yield* verifyInstalledDependencies(tmp, [dep]);

        yield* fs.writeFile(payloadPath, utf8("corrupted-signtool"));
        const altered = yield* Effect.flip(verifyInstalledDependencies(tmp, [dep]));
        assert.strictEqual(altered._tag, "InvalidPinnedModule");
        assert.include(altered.message, "SHA-256 mismatch");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("rejects a missing signing function before reporting a verified import", () => {
    const probe = PINNED_TRUSTED_SIGNING_PROBE;
    assert.isString(probe);
    const check = probe.indexOf(
      "if (-not $loaded[0].ExportedFunctions.ContainsKey('Invoke-TrustedSigning')) { throw",
    );
    assert.isAbove(check, probe.indexOf("$loaded[0].Path"));
    assert.isAbove(probe.indexOf("VERIFIED:"), check);
    assert.isTrue(
      PINNED_TRUSTED_SIGNING_SCRIPT.startsWith(probe.slice(0, probe.indexOf("Write-Output"))),
    );
    assert.notInclude(probe, "TrustedSigning\\Invoke-TrustedSigning");
    assert.notInclude(probe, "LAZURIO_SIGN_FILE");
  });

  it("isolates PowerShell module loading and never invokes Install-Module or Install-Package", () => {
    assert.include(PINNED_TRUSTED_SIGNING_SCRIPT, "$PSModuleAutoloadingPreference = 'None'");
    assert.include(
      PINNED_TRUSTED_SIGNING_SCRIPT,
      "Import-Module -Name $manifest -RequiredVersion $expectedVersion -Force",
    );
    assert.notInclude(PINNED_TRUSTED_SIGNING_SCRIPT, "Import-Module -LiteralPath");
    assert.include(
      PINNED_TRUSTED_SIGNING_SCRIPT,
      "[System.IO.Path]::IsPathFullyQualified($manifest)",
    );
    assert.include(PINNED_TRUSTED_SIGNING_SCRIPT, "$loaded[0].Guid");
    assert.include(PINNED_TRUSTED_SIGNING_SCRIPT, TRUSTED_SIGNING_GUID);
    assert.include(PINNED_TRUSTED_SIGNING_SCRIPT, "$loaded[0].Version");
    assert.include(PINNED_TRUSTED_SIGNING_SCRIPT, "$loaded[0].Path");
    assert.include(PINNED_TRUSTED_SIGNING_SCRIPT, "TrustedSigning\\Invoke-TrustedSigning");
    assert.notInclude(PINNED_TRUSTED_SIGNING_SCRIPT, "Install-Module");
    assert.notInclude(PINNED_TRUSTED_SIGNING_SCRIPT, "Install-Package");
    assert.notInclude(PINNED_TRUSTED_SIGNING_SCRIPT, "Install-PackageProvider");
  });

  it.effect(
    "routes both signing configs through signtoolOptions.sign without azureSignOptions",
    () =>
      Effect.gen(function* () {
        const prod = yield* readYamlConfig("apps/desktop/electron-builder.windows-signing.yml");
        const prodWin = prod["win"] as Readonly<Record<string, unknown>> | undefined;
        assert.isUndefined(prodWin?.["azureSignOptions"]);
        const prodSigntool = prodWin?.["signtoolOptions"] as
          | Readonly<Record<string, unknown>>
          | undefined;
        assert.strictEqual(prodSigntool?.["sign"], "../../scripts/sign-windows-trusted.ts");
        assert.deepStrictEqual(prodSigntool?.["signingHashAlgorithms"], ["sha256"]);

        const trial = yield* readYamlConfig("apps/desktop/trial/electron-builder.trial-signed.yml");
        const trialWin = trial["win"] as Readonly<Record<string, unknown>> | undefined;
        assert.isUndefined(trialWin?.["azureSignOptions"]);
        const trialSigntool = trialWin?.["signtoolOptions"] as
          | Readonly<Record<string, unknown>>
          | undefined;
        assert.strictEqual(trialSigntool?.["sign"], "../../scripts/sign-windows-trial.ts");
        assert.deepStrictEqual(trialSigntool?.["signingHashAlgorithms"], ["sha256"]);
      }),
  );

  it.effect("verifyPackageBytes accepts matching bytes", () =>
    Effect.gen(function* () {
      const bytes = utf8("hello");
      const digest = sha256Hex(bytes);
      const checked = yield* verifyPackageBytes(
        {
          packageId: "test",
          version: "1.0.0",
          publishedAt: "2025-01-01T00:00:00Z",
          url: "https://example.invalid/test.nupkg",
          sha256: digest,
          archiveFileName: "test.nupkg",
        },
        bytes,
      );
      assert.strictEqual(checked, digest);
    }),
  );
});
