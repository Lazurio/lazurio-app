// Pinned Microsoft Artifact Signing (TrustedSigning PowerShell module 0.5.8) and its three runtime
// NuGet packages declared in NugetInstall.psm1 (docs/signing.md, ADR 0001 point 5).
//
// electron-builder's built-in WindowsSignAzureManager runs
// `Install-Module -Name TrustedSigning -MinimumVersion 0.5.0 -Force` on every build and relies on
// module auto-loading from PSModulePath. Routing stable Windows signing through
// `signtoolOptions.sign` (apps/desktop/scripts/sign-windows-trusted.ts) bypasses WindowsSignAzureManager
// completely: each archive is verified by SHA-256 before extraction, the module's manifest and
// files are re-verified before signing, PowerShell runs with `$PSModuleAutoloadingPreference = 'None'`
// and `Import-Module -Name ... -RequiredVersion 0.5.8`, and the pre-populated verified NuGet
// packages prevent NugetInstall.psm1 from making any unverified download.
// @effect-diagnostics-next-line nodeBuiltinImport:off - SHA-256 digests of pinned archives and files.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export interface PinnedPackage {
  readonly packageId: string;
  readonly version: string;
  readonly publishedAt: string;
  readonly url: string;
  readonly sha256: string;
  readonly archiveFileName: string;
}

export interface PinnedDependencyPackage extends PinnedPackage {
  readonly requiredFile: string;
  readonly requiredFileSha256: string;
}

export const TRUSTED_SIGNING_GUID = "51261d10-6995-404c-a542-9807caa2f642";
export const TRUSTED_SIGNING_ROOT_MODULE = "TrustedSigning.psm1";
const MINIMUM_RELEASE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export const PINNED_TRUSTED_SIGNING_MODULE: PinnedPackage & {
  readonly guid: string;
  readonly rootModule: string;
  readonly fileDigests: Readonly<Record<string, string>>;
} = {
  packageId: "TrustedSigning",
  version: "0.5.8",
  publishedAt: "2025-07-11T18:24:13.223Z",
  url: "https://www.powershellgallery.com/api/v2/package/TrustedSigning/0.5.8",
  sha256: "a6efb194854ccf028249db9549c3fddc1160a2d6f6e83c4b608bc89050c43bbd",
  archiveFileName: "TrustedSigning.0.5.8.nupkg",
  guid: TRUSTED_SIGNING_GUID,
  rootModule: TRUSTED_SIGNING_ROOT_MODULE,
  fileDigests: {
    "TrustedSigning.psd1": "38b9826d2d62e3a2a8ddfa7577d56cd920b06459c6ce85d09447b4be5f140f74",
    "TrustedSigning.psm1": "dbd19f927816e8f80e4a79d79b3d80b2cbf266e244b8f3f6c25a8b93a55c4f18",
    "NugetInstall/NugetInstall.psm1":
      "68ff2b52e8a7d1f8f350aab4e5aac79b96c39ae8ab6a0deda8553c9e1f047141",
    "SignTool/SignTool.psm1": "26f086f697ab58f01e95920c3bcc3c25a24216fd8c6a3683b2bd4f8d7b431125",
    "Metadata/Metadata.psm1": "8862f752a23222fb15a49c010c5c77cb848074c51a9d13e0171c65cb98cff044",
    "FileFormat/FileFormat.psm1":
      "f0b0b66945c9ce93836fff6578e5767024a58b2eaa615b0df4fd16c5e2565b37",
    "SignCli/SignCli.psm1": "0e5430f553665b8f4e59e70255ede4d9d0fed6974e978c176e51949a16935155",
  },
};

// Runtime NuGet packages that TrustedSigning 0.5.8's NugetInstall.psm1 expects under
// `%LOCALAPPDATA%\TrustedSigning\<PackageName>\<PackageName>.<PackageVersion>`. None of these
// packages declares transitive dependencies in its .nuspec.
export const PINNED_TRUSTED_SIGNING_DEPS: ReadonlyArray<PinnedDependencyPackage> = [
  {
    packageId: "Microsoft.Windows.SDK.BuildTools",
    version: "10.0.26100.4188",
    publishedAt: "2025-05-19T16:55:46.090Z",
    url: "https://api.nuget.org/v3-flatcontainer/microsoft.windows.sdk.buildtools/10.0.26100.4188/microsoft.windows.sdk.buildtools.10.0.26100.4188.nupkg",
    sha256: "180deb372659029864c10a0c04787833234d64aacd1d2c0661d2c00295d8e022",
    archiveFileName: "microsoft.windows.sdk.buildtools.10.0.26100.4188.nupkg",
    requiredFile: "bin/10.0.26100.0/x64/signtool.exe",
    requiredFileSha256: "0e2896a643540cad3b7078c796c2135911d224f3e76a8284b71673d621220921",
  },
  {
    packageId: "Microsoft.Trusted.Signing.Client",
    version: "1.0.95",
    publishedAt: "2025-06-23T14:38:16.620Z",
    url: "https://api.nuget.org/v3-flatcontainer/microsoft.trusted.signing.client/1.0.95/microsoft.trusted.signing.client.1.0.95.nupkg",
    sha256: "3bfcf1e0a3cb42af1692f0a8ed45c15de070c2de86f28a59b2795d904d8a920f",
    archiveFileName: "microsoft.trusted.signing.client.1.0.95.nupkg",
    requiredFile: "bin/x64/Azure.CodeSigning.Dlib.dll",
    requiredFileSha256: "a359b420f676bc0223a379a84ca8369588ae7f265fd4f3e761e3425cba376916",
  },
  {
    packageId: "sign",
    version: "0.9.1-beta.24469.1",
    publishedAt: "2024-09-30T18:57:41.880Z",
    url: "https://api.nuget.org/v3-flatcontainer/sign/0.9.1-beta.24469.1/sign.0.9.1-beta.24469.1.nupkg",
    sha256: "08547275544d32ecc1fadac466b93da6b71075a98e9a72c21124f8b8c2340019",
    archiveFileName: "sign.0.9.1-beta.24469.1.nupkg",
    requiredFile: "tools/net8.0/any/sign.dll",
    requiredFileSha256: "9953789bd031f68e5b36a2044fe33c8800abb954264393dc96c04f6143d53877",
  },
];

class PackageDigestMismatch extends Schema.TaggedError<PackageDigestMismatch>()(
  "PackageDigestMismatch",
  {
    packageId: Schema.String,
    version: Schema.String,
    expectedSha256: Schema.String,
    actualSha256: Schema.String,
  },
) {
  override get message(): string {
    return `${this.packageId} ${this.version} SHA-256 mismatch: expected ${this.expectedSha256}, got ${this.actualSha256}`;
  }
}

class InvalidPackageArchive extends Schema.TaggedError<InvalidPackageArchive>()(
  "InvalidPackageArchive",
  {
    packageId: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `${this.packageId} archive is invalid: ${this.reason}`;
  }
}

class InvalidPinnedModule extends Schema.TaggedError<InvalidPinnedModule>()("InvalidPinnedModule", {
  problems: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `pinned TrustedSigning verification failed:\n${this.problems.join("\n")}`;
  }
}

export const sha256Hex = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

// Verifies that every pinned package satisfies ADR 0001 point 5 (at least 7 days old at `nowMs`).
export const releaseAgeProblems = (
  packages: ReadonlyArray<PinnedPackage>,
  nowMs: number,
): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  for (const pkg of packages) {
    const parsed = DateTime.make(pkg.publishedAt);
    if (parsed._tag === "None") {
      problems.push(`${pkg.packageId} ${pkg.version} has an unparseable publishedAt date`);
      continue;
    }
    const ageMs = nowMs - DateTime.toEpochMillis(parsed.value);
    if (ageMs < MINIMUM_RELEASE_AGE_MS) {
      problems.push(`${pkg.packageId} ${pkg.version} is younger than 7 days (ADR 0001 point 5)`);
    }
  }
  return problems;
};

export const verifyPackageBytes = Effect.fn("windowsTrustedSigning.verifyPackageBytes")(function* (
  pkg: PinnedPackage,
  bytes: Uint8Array,
) {
  const actualSha256 = sha256Hex(bytes);
  if (actualSha256.toLowerCase() !== pkg.sha256.toLowerCase()) {
    return yield* new PackageDigestMismatch({
      packageId: pkg.packageId,
      version: pkg.version,
      expectedSha256: pkg.sha256.toLowerCase(),
      actualSha256,
    });
  }
  return actualSha256;
});

interface ZipEntry {
  readonly entryPath: string;
  readonly bytes: Uint8Array;
}

const normalizeZipEntryPath = (raw: string): string | null => {
  const unified = raw.replaceAll("\\", "/");
  if (unified === "" || unified.startsWith("/") || /^[A-Za-z]:/u.test(unified)) return null;
  const parts = unified.split("/");
  const clean: Array<string> = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") return null;
    clean.push(part);
  }
  return clean.join("/");
};

// Pure ZIP reader supporting Store (0) and Deflate (8), refusing Zip Slip paths and malformed
// headers. Always called only after `verifyPackageBytes` authenticated the archive's SHA-256.
export const readZipEntries = Effect.fn("windowsTrustedSigning.readZipEntries")(function* (
  packageId: string,
  archive: Uint8Array,
) {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  // Locate End of Central Directory signature 0x06054b50 from the end of the archive.
  const minEocd = Math.max(0, archive.byteLength - 65557);
  let eocdOffset = -1;
  for (let offset = archive.byteLength - 22; offset >= minEocd; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset === -1) {
    return yield* new InvalidPackageArchive({ packageId, reason: "missing ZIP central directory" });
  }
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (cdOffset + cdSize > eocdOffset) {
    return yield* new InvalidPackageArchive({
      packageId,
      reason: "central directory out of bounds",
    });
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const entries: Array<ZipEntry> = [];
  let cursor = cdOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > cdOffset + cdSize || view.getUint32(cursor, true) !== 0x02014b50) {
      return yield* new InvalidPackageArchive({
        packageId,
        reason: "corrupt central directory header",
      });
    }
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    if (cursor + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) {
      return yield* new InvalidPackageArchive({
        packageId,
        reason: "central directory entry extends beyond central directory",
      });
    }
    const rawName = yield* Effect.try({
      try: () => decoder.decode(archive.subarray(cursor + 46, cursor + 46 + nameLen)),
      catch: () =>
        new InvalidPackageArchive({ packageId, reason: "entry path is not valid UTF-8" }),
    });
    cursor += 46 + nameLen + extraLen + commentLen;
    if (rawName.endsWith("/") || rawName.endsWith("\\")) continue;
    const safePath = normalizeZipEntryPath(rawName);
    if (safePath === null || safePath === "") {
      return yield* new InvalidPackageArchive({
        packageId,
        reason: `unsafe archive entry path "${rawName}"`,
      });
    }
    if (
      localHeaderOffset + 30 > archive.byteLength ||
      view.getUint32(localHeaderOffset, true) !== 0x04034b50
    ) {
      return yield* new InvalidPackageArchive({ packageId, reason: "corrupt local file header" });
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > archive.byteLength) {
      return yield* new InvalidPackageArchive({ packageId, reason: "entry payload out of bounds" });
    }
    const compressed = archive.subarray(dataStart, dataEnd);
    const content =
      method === 0
        ? compressed
        : method === 8
          ? yield* Effect.try({
              try: () => new Uint8Array(NodeZlib.inflateRawSync(compressed)),
              catch: () =>
                new InvalidPackageArchive({
                  packageId,
                  reason: `failed to inflate "${safePath}"`,
                }),
            })
          : yield* new InvalidPackageArchive({
              packageId,
              reason: `unsupported ZIP compression method ${method} for "${safePath}"`,
            });
    if (content.byteLength !== uncompressedSize) {
      return yield* new InvalidPackageArchive({
        packageId,
        reason: `uncompressed size mismatch for "${safePath}"`,
      });
    }
    entries.push({ entryPath: safePath, bytes: content });
  }
  return entries;
});

// Verifies the archive SHA-256 first, then writes every entry cleanly into `targetDir`.
export const extractVerifiedPackage = Effect.fn("windowsTrustedSigning.extractVerifiedPackage")(
  function* (pkg: PinnedPackage, archiveBytes: Uint8Array, targetDir: string) {
    yield* verifyPackageBytes(pkg, archiveBytes);
    const entries = yield* readZipEntries(pkg.packageId, archiveBytes);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.remove(targetDir, { recursive: true, force: true }).pipe(Effect.ignore);
    yield* fs.makeDirectory(targetDir, { recursive: true });
    for (const entry of entries) {
      const destination = path.join(targetDir, ...entry.entryPath.split("/"));
      yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
      yield* fs.writeFile(destination, entry.bytes);
    }
  },
);

interface ParsedModuleManifest {
  readonly moduleVersion: string | null;
  readonly guid: string | null;
  readonly rootModule: string | null;
}

const matchManifestString = (text: string, key: string): string | null => {
  const regex = new RegExp(`^\\s*${key}\\s*=\\s*['"]([^'"]+)['"]`, "mu");
  return regex.exec(text)?.[1] ?? null;
};

const parseModuleManifest = (psd1Text: string): ParsedModuleManifest => ({
  moduleVersion: matchManifestString(psd1Text, "ModuleVersion"),
  guid: matchManifestString(psd1Text, "GUID"),
  rootModule: matchManifestString(psd1Text, "RootModule"),
});

export const manifestProblems = (
  psd1Text: string,
  expected: {
    readonly version: string;
    readonly guid: string;
    readonly rootModule: string;
  },
): ReadonlyArray<string> => {
  const parsed = parseModuleManifest(psd1Text);
  const problems: Array<string> = [];
  if (parsed.moduleVersion !== expected.version) {
    problems.push(
      `TrustedSigning.psd1 ModuleVersion is "${parsed.moduleVersion ?? "<missing>"}", expected "${expected.version}"`,
    );
  }
  if (parsed.guid?.toLowerCase() !== expected.guid.toLowerCase()) {
    problems.push(
      `TrustedSigning.psd1 GUID is "${parsed.guid ?? "<missing>"}", expected "${expected.guid}"`,
    );
  }
  if (parsed.rootModule !== expected.rootModule) {
    problems.push(
      `TrustedSigning.psd1 RootModule is "${parsed.rootModule ?? "<missing>"}", expected "${expected.rootModule}"`,
    );
  }
  return problems;
};

// A module name or relative path could let PowerShell search PSModulePath.
export const verifySigningManifest = Effect.fn("windowsTrustedSigning.verifySigningManifest")(
  function* (manifest: string) {
    const path = yield* Path.Path;
    if (
      !path.isAbsolute(manifest) ||
      path.resolve(manifest) !== manifest ||
      path.basename(manifest) !== "TrustedSigning.psd1" ||
      /[*?[\]`]/u.test(manifest)
    ) {
      return yield* new InvalidPinnedModule({
        problems: ["expected an absolute path to TrustedSigning.psd1 without wildcards"],
      });
    }
    return yield* verifyInstalledModule(path.dirname(manifest));
  },
);

// Re-verifies the installed pinned TrustedSigning module directory on disk: exact manifest version,
// GUID, RootModule, and SHA-256 of every pinned PowerShell source file.
export const verifyInstalledModule = Effect.fn("windowsTrustedSigning.verifyInstalledModule")(
  function* (
    moduleDir: string,
    expected: {
      readonly version: string;
      readonly guid: string;
      readonly rootModule: string;
      readonly fileDigests: Readonly<Record<string, string>>;
    } = PINNED_TRUSTED_SIGNING_MODULE,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const manifestPath = path.join(moduleDir, "TrustedSigning.psd1");
    if (!(yield* fs.exists(manifestPath))) {
      return yield* new InvalidPinnedModule({
        problems: [`missing pinned manifest ${manifestPath}`],
      });
    }
    const manifestText = yield* fs.readFileString(manifestPath);
    const problems: Array<string> = [...manifestProblems(manifestText, expected)];
    for (const [relativePath, expectedDigest] of Object.entries(expected.fileDigests)) {
      const filePath = path.join(moduleDir, ...relativePath.split("/"));
      if (!(yield* fs.exists(filePath))) {
        problems.push(`missing pinned module file: ${relativePath}`);
        continue;
      }
      const actualDigest = sha256Hex(yield* fs.readFile(filePath));
      if (actualDigest !== expectedDigest.toLowerCase()) {
        problems.push(
          `pinned module file ${relativePath} SHA-256 mismatch: expected ${expectedDigest}, got ${actualDigest}`,
        );
      }
    }
    if (problems.length > 0) return yield* new InvalidPinnedModule({ problems });
    return manifestPath;
  },
);

export const dependencyInstallDir = (
  depsRoot: string,
  dep: PinnedDependencyPackage,
  pathJoin: (...parts: Array<string>) => string,
): string => pathJoin(depsRoot, dep.packageId, `${dep.packageId}.${dep.version}`);

// Re-verifies that all three runtime NuGet dependencies exist under `depsRoot` and their payload
// binaries match the pinned SHA-256 digests, so NugetInstall.psm1 never triggers any download.
export const verifyInstalledDependencies = Effect.fn(
  "windowsTrustedSigning.verifyInstalledDependencies",
)(function* (
  depsRoot: string,
  deps: ReadonlyArray<PinnedDependencyPackage> = PINNED_TRUSTED_SIGNING_DEPS,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const problems: Array<string> = [];
  for (const dep of deps) {
    const installDir = dependencyInstallDir(depsRoot, dep, (...parts) => path.join(...parts));
    const payloadPath = path.join(installDir, ...dep.requiredFile.split("/"));
    if (!(yield* fs.exists(payloadPath))) {
      problems.push(
        `missing pinned dependency payload: ${dep.packageId} ${dep.version} (${dep.requiredFile})`,
      );
      continue;
    }
    const actualDigest = sha256Hex(yield* fs.readFile(payloadPath));
    if (actualDigest !== dep.requiredFileSha256.toLowerCase()) {
      problems.push(
        `pinned dependency payload ${dep.packageId} ${dep.version} (${dep.requiredFile}) SHA-256 mismatch: expected ${dep.requiredFileSha256}, got ${actualDigest}`,
      );
    }
  }
  if (problems.length > 0) return yield* new InvalidPinnedModule({ problems });
});

// Constant PowerShell script executed by `apps/desktop/scripts/sign-windows-trusted.ts` (zero interpolation:
// every input arrives through `$env:LAZURIO_SIGN_*`). Disables implicit module auto-loading so
// neither a different TrustedSigning version on PSModulePath nor PackageManagement/Install-Package
// can ever load behind our back.
const pinnedImport = [
  "$ErrorActionPreference = 'Stop'",
  "$PSModuleAutoloadingPreference = 'None'",
  'Import-Module -Name "$PSHOME/Modules/Microsoft.PowerShell.Management/Microsoft.PowerShell.Management.psd1", "$PSHOME/Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop',
  "Remove-Module -Name TrustedSigning -Force -ErrorAction SilentlyContinue",
  "$manifest = $env:LAZURIO_SIGN_MANIFEST",
  "$expectedVersion = $env:LAZURIO_SIGN_VERSION",
  "if ([string]::IsNullOrWhiteSpace($manifest) -or [string]::IsNullOrWhiteSpace($expectedVersion)) { throw 'Missing pinned TrustedSigning environment variables.' }",
  "if (-not [System.IO.Path]::IsPathFullyQualified($manifest) -or [System.IO.Path]::GetFileName($manifest) -cne 'TrustedSigning.psd1') { throw 'Expected an absolute TrustedSigning manifest path.' }",
  "$expectedRoot = [System.IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $manifest) 'TrustedSigning.psm1'))",
  "Import-Module -Name $manifest -RequiredVersion $expectedVersion -Force -ErrorAction Stop",
  "$loaded = @(Get-Module -Name TrustedSigning)",
  'if ($loaded.Count -ne 1) { throw "Expected exactly 1 TrustedSigning module, got $($loaded.Count)." }',
  `if ($loaded[0].Guid -ne [guid]'${TRUSTED_SIGNING_GUID}') { throw 'Unexpected TrustedSigning GUID.' }`,
  'if ($loaded[0].Version.ToString() -cne $expectedVersion) { throw "Loaded TrustedSigning version $($loaded[0].Version) does not match pinned $expectedVersion." }',
  'if ([System.IO.Path]::GetFullPath($loaded[0].Path) -ine $expectedRoot) { throw "Loaded TrustedSigning path $($loaded[0].Path) does not match pinned $expectedRoot." }',
  "if (-not $loaded[0].ExportedFunctions.ContainsKey('Invoke-TrustedSigning')) { throw 'Missing Invoke-TrustedSigning function.' }",
].join("\n");

// The probe shares the full import but carries no signing command, even if its environment changes.
export const PINNED_TRUSTED_SIGNING_PROBE = [
  pinnedImport,
  'Write-Output "VERIFIED:$($loaded[0].Version):$($loaded[0].Path)"',
].join("\n");

export const PINNED_TRUSTED_SIGNING_SCRIPT = [
  pinnedImport,
  "if ($env:LAZURIO_SIGN_MODE -cne 'sign') { throw 'Missing explicit signing mode.' }",
  "TrustedSigning\\Invoke-TrustedSigning -Endpoint $env:LAZURIO_SIGN_ENDPOINT -CodeSigningAccountName $env:LAZURIO_SIGN_ACCOUNT -CertificateProfileName $env:LAZURIO_SIGN_PROFILE -FileDigest 'SHA256' -TimestampRfc3161 'http://timestamp.acs.microsoft.com' -TimestampDigest 'SHA256' -Files $env:LAZURIO_SIGN_FILE",
].join("\n");
