// Verification rules for the isolated Windows acceptance of a signed stable candidate
// (apps/desktop/trial/signed-acceptance.ps1, docs/signing.md): exact version matching, candidate
// binary digests, preserved data content, and Schema-checked Authenticode refusal payloads.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { publisherMatches, readUpdateConfig, VALID } from "./windows-signature.ts";

// System.Management.Automation.SignatureStatus.NotSigned.
const NOT_SIGNED = 2;

const SHA256_HEX = /^[0-9a-f]{64}$/iu;

class InvalidAsar extends Schema.TaggedError<InvalidAsar>()("InvalidAsar", {
  reason: Schema.String,
}) {
  override get message(): string {
    return `unreadable app.asar: ${this.reason}`;
  }
}

const AsarPackageEntry = Schema.Struct({
  size: Schema.Number,
  offset: Schema.String,
  unpacked: Schema.optional(Schema.Boolean),
});

const AsarHeader = Schema.Struct({
  files: Schema.Struct({
    "package.json": AsarPackageEntry,
  }),
});
const decodeAsarHeader = Schema.decodeUnknownEffect(Schema.fromJsonString(AsarHeader));

const PackageJsonVersion = Schema.Struct({
  version: Schema.String,
});
const decodePackageJsonVersion = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PackageJsonVersion),
);

// Reads package.json's exact SemVer version (including `-nightly.YYYYMMDD.N`) straight from an
// Electron `resources/app.asar` archive. Windows PE `VersionInfo.ProductVersion` drops prerelease
// labels (`0.1.15-nightly.20261211.207` becomes `0.1.15`), so PE metadata alone cannot tell a
// nightly apart from the stable release of the same core version.
export const readAsarPackageVersion = Effect.fn("windowsAcceptance.readAsarPackageVersion")(
  function* (bytes: Uint8Array) {
    if (bytes.byteLength < 16) {
      return yield* new InvalidAsar({ reason: "archive is shorter than the 16-byte ASAR header" });
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sizePicklePayload = view.getUint32(0, true);
    const headerSize = view.getUint32(4, true);
    const headerPicklePayload = view.getUint32(8, true);
    const headerStringLength = view.getUint32(12, true);
    if (sizePicklePayload < 4) {
      return yield* new InvalidAsar({ reason: "outer pickle payload is smaller than 4 bytes" });
    }
    if (headerSize < 8 || 8 + headerSize > bytes.byteLength) {
      return yield* new InvalidAsar({ reason: "header extends beyond archive size" });
    }
    if (headerPicklePayload > headerSize - 4 || headerStringLength > headerPicklePayload - 4) {
      return yield* new InvalidAsar({ reason: "header JSON length exceeds header pickle size" });
    }
    if (16 + headerStringLength > 8 + headerSize) {
      return yield* new InvalidAsar({ reason: "header JSON extends beyond header boundary" });
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const headerJson = yield* Effect.try({
      try: () => decoder.decode(bytes.subarray(16, 16 + headerStringLength)),
      catch: () => new InvalidAsar({ reason: "header JSON is not valid UTF-8" }),
    });
    const header = yield* decodeAsarHeader(headerJson).pipe(
      Effect.mapError(() => new InvalidAsar({ reason: "header lacks package.json entry" })),
    );
    const entry = header.files["package.json"];
    if (entry.unpacked === true) {
      return yield* new InvalidAsar({ reason: "package.json must be inside app.asar" });
    }
    if (!/^\d+$/u.test(entry.offset) || !Number.isSafeInteger(entry.size) || entry.size <= 0) {
      return yield* new InvalidAsar({ reason: "package.json has invalid offset or size" });
    }
    const start = 8 + headerSize + Number(entry.offset);
    const end = start + entry.size;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end > bytes.byteLength) {
      return yield* new InvalidAsar({ reason: "package.json extends beyond archive size" });
    }
    const packageJson = yield* Effect.try({
      try: () => decoder.decode(bytes.subarray(start, end)),
      catch: () => new InvalidAsar({ reason: "package.json is not valid UTF-8" }),
    });
    const pkg = yield* decodePackageJsonVersion(packageJson).pipe(
      Effect.mapError(() => new InvalidAsar({ reason: "package.json lacks a string version" })),
    );
    if (pkg.version.trim() === "") {
      return yield* new InvalidAsar({ reason: "package.json version is empty" });
    }
    return pkg.version;
  },
);

// Compare before printing the version: trimming console output could hide an ASAR mismatch.
export const readSourceVersion = Effect.fn("windowsAcceptance.readSourceVersion")(function* (
  bytes: Uint8Array,
  installerName: string,
) {
  const version = yield* readAsarPackageVersion(bytes);
  if (installerName !== `Lazurio-App-Setup-${version}.exe`) {
    return yield* new InvalidAsar({ reason: "source version does not match the installer name" });
  }
  return version;
});

export interface CandidateIdentityCheck {
  readonly expectedVersion: string;
  readonly expectedExeSha256: string;
  readonly expectedAsarSha256: string;
  readonly actualVersion: string;
  readonly actualExeSha256: string;
  readonly actualAsarSha256: string;
}

// Exact identity check for the installed candidate: exact full SemVer version equality (never a
// prefix match) AND exact SHA-256 equality of both `Lazurio App.exe` and `resources/app.asar`
// captured from a clean install of the candidate installer.
export const candidateIdentityProblems = (input: CandidateIdentityCheck): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  if (input.expectedVersion.trim() === "") {
    problems.push("expected candidate version is empty");
  } else if (input.actualVersion !== input.expectedVersion) {
    problems.push(
      `installed version is "${input.actualVersion}", expected exact "${input.expectedVersion}"`,
    );
  }
  if (!SHA256_HEX.test(input.expectedExeSha256) || !SHA256_HEX.test(input.actualExeSha256)) {
    problems.push("Lazurio App.exe SHA-256 is not a 64-character hex digest");
  } else if (input.actualExeSha256.toLowerCase() !== input.expectedExeSha256.toLowerCase()) {
    problems.push("installed Lazurio App.exe SHA-256 does not match the clean candidate");
  }
  if (!SHA256_HEX.test(input.expectedAsarSha256) || !SHA256_HEX.test(input.actualAsarSha256)) {
    problems.push("resources/app.asar SHA-256 is not a 64-character hex digest");
  } else if (input.actualAsarSha256.toLowerCase() !== input.expectedAsarSha256.toLowerCase()) {
    problems.push("installed resources/app.asar SHA-256 does not match the clean candidate");
  }
  return problems;
};

const KeystoreRecord = Schema.Struct({
  version: Schema.String,
  result: Schema.String,
});
const decodeKeystoreRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(KeystoreRecord));

export const keystoreCheckProblems = Effect.fn("windowsAcceptance.keystoreCheckProblems")(
  function* (input: {
    readonly text: string;
    readonly expectedVersion: string;
    readonly expectedResult: "created" | "opened";
  }) {
    const decoded = yield* decodeKeystoreRecord(input.text).pipe(Effect.option);
    if (decoded._tag === "None") {
      return ["keystore-check.json did not decode as a keystore check record"] as const;
    }
    const problems: Array<string> = [];
    if (decoded.value.version !== input.expectedVersion) {
      problems.push(
        `keystore-check.json version is "${decoded.value.version}", expected exact "${input.expectedVersion}"`,
      );
    }
    if (decoded.value.result !== input.expectedResult) {
      problems.push(
        `keystore-check.json result is "${decoded.value.result}", expected "${input.expectedResult}"`,
      );
    }
    return problems;
  },
);

export const markerContentProblems = (input: {
  readonly expected: string;
  readonly actual: string | null;
}): ReadonlyArray<string> => {
  if (input.expected.trim() === "") return ["expected marker content is empty"];
  if (input.actual === null) return ["data marker file is missing"];
  if (input.actual.trim() !== input.expected.trim()) {
    return ["data marker content changed during the update or refusal check"];
  }
  return [];
};

const UpdateSettingsFile = Schema.Struct({
  channel: Schema.Literals(["latest", "nightly"]),
});
const decodeUpdateSettings = Schema.decodeUnknownEffect(Schema.fromJsonString(UpdateSettingsFile));

export const updateSettingsChannelProblems = Effect.fn(
  "windowsAcceptance.updateSettingsChannelProblems",
)(function* (input: { readonly text: string; readonly expectedChannel: "latest" | "nightly" }) {
  const decoded = yield* decodeUpdateSettings(input.text).pipe(Effect.option);
  if (decoded._tag === "None") {
    return ["updates.json did not decode"] as const;
  }
  if (decoded.value.channel !== input.expectedChannel) {
    return [
      `updates.json channel is "${decoded.value.channel}", expected "${input.expectedChannel}"`,
    ] as const;
  }
  return [] as const;
});

const SignatureRawInfo = Schema.Struct({
  Status: Schema.Number,
  SignerCertificate: Schema.NullOr(
    Schema.Struct({
      Subject: Schema.String,
    }),
  ),
});
const decodeSignatureRawInfo = Schema.decodeUnknownEffect(Schema.fromJsonString(SignatureRawInfo));

// Extracts the first balanced `{ ... }` JSON object starting at `startIndex` (which must point at
// `{`), respecting JSON strings and escape sequences.
export const extractBalancedJsonObject = (text: string, startIndex: number): string | null => {
  if (text[startIndex] !== "{") return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = startIndex; index < text.length; index += 1) {
    const ch = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(startIndex, index + 1);
    }
  }
  return null;
};

export type RefusalKind = "unsigned" | "foreign";

// Verifies electron-updater's signature refusal logs (NsisUpdater.js): no `update ready`,
// expected `publisherNames`, `Status === 2` with null signer for `unsigned`, and `Status === 0`
// with a non-matching Subject for `foreign`.
export const refusalLogProblems = Effect.fn("windowsAcceptance.refusalLogProblems")(
  function* (input: {
    readonly kind: RefusalKind;
    readonly expectedVersion: string;
    readonly expectedPublisher: string;
    readonly expectedPid: string;
    // The pinned verifier, NsisUpdater and the candidate all report to this run's stderr.
    readonly logText: string;
    readonly stdoutText?: string;
  }) {
    const problems: Array<string> = [];
    if (input.logText.includes("update ready") || input.stdoutText?.includes("update ready")) {
      problems.push(`candidate marked the refused ${input.kind} update as ready`);
    }
    const warning = "Sign verification failed, installer signed with incorrect certificate: ";
    const warningIndex = input.logText.indexOf(warning);
    if (warningIndex === -1 || warningIndex !== input.logText.lastIndexOf(warning)) {
      problems.push(`expected one signature verification warning for ${input.kind}`);
    }
    const rejection = " is not signed by the application owner: ";
    const prefix = `New version ${input.expectedVersion}${rejection}publisherNames: `;
    const markerIndex = input.logText.indexOf(prefix);
    if (markerIndex === -1) {
      problems.push(
        `log lacks NsisUpdater refusal line for version ${input.expectedVersion} (${input.kind})`,
      );
      return problems;
    }
    const rawMarker = ", raw info: ";
    const afterPrefix = markerIndex + prefix.length;
    const rawIndex = input.logText.indexOf(rawMarker, afterPrefix);
    if (rawIndex === -1) {
      problems.push(`refusal line for ${input.kind} lacks raw Authenticode info`);
      return problems;
    }
    const listedPublishers = input.logText
      .slice(afterPrefix, rawIndex)
      .split(" | ")
      .map((entry) => entry.trim())
      .filter((entry) => entry !== "");
    if (!listedPublishers.includes(input.expectedPublisher.trim())) {
      problems.push("refusal line publisherNames did not include the expected publisher");
    }
    const jsonStart = rawIndex + rawMarker.length;
    const jsonText = extractBalancedJsonObject(input.logText, jsonStart);
    if (jsonText === null) {
      problems.push(`refusal line for ${input.kind} has no complete JSON raw info object`);
      return problems;
    }
    // Require one complete warning/error pair followed by the exact process-bound marker.
    // A code in arbitrary text, stdout, another attempt or a previous start is not evidence.
    const end = jsonStart + jsonText.length;
    const refusal = "publisherNames: " + input.logText.slice(afterPrefix, end);
    const marker = "downloadUpdate rejected:";
    const expected = `[${input.expectedPid}] ${marker} ERR_UPDATER_INVALID_SIGNATURE`;
    if (
      !/^[1-9]\d*$/u.test(input.expectedPid) ||
      !input.logText.slice(0, markerIndex).includes(warning + refusal) ||
      input.logText.indexOf(rejection) !== input.logText.lastIndexOf(rejection) ||
      input.logText.indexOf(marker) !== input.logText.lastIndexOf(marker) ||
      input.stdoutText?.includes(marker) ||
      !input.logText.slice(end).split(/\r?\n/u).slice(1).includes(expected)
    ) {
      problems.push(
        `missing or ambiguous ERR_UPDATER_INVALID_SIGNATURE download evidence for ${input.kind}`,
      );
    }
    const rawInfo = yield* decodeSignatureRawInfo(jsonText).pipe(Effect.option);
    if (rawInfo._tag === "None") {
      problems.push(`refusal raw info for ${input.kind} did not decode through Schema`);
      return problems;
    }
    if (input.kind === "unsigned") {
      if (rawInfo.value.Status !== NOT_SIGNED) {
        problems.push(
          `unsigned refusal reported Status ${rawInfo.value.Status}, expected ${NOT_SIGNED} (NotSigned)`,
        );
      }
      if (rawInfo.value.SignerCertificate !== null) {
        problems.push("unsigned refusal unexpectedly carried a SignerCertificate");
      }
    } else {
      if (rawInfo.value.Status !== VALID) {
        problems.push(
          `foreign refusal reported Status ${rawInfo.value.Status}, expected ${VALID} (Valid signature from another publisher)`,
        );
      }
      if (rawInfo.value.SignerCertificate === null) {
        problems.push("foreign refusal lacked a SignerCertificate");
      } else if (
        publisherMatches(input.expectedPublisher, rawInfo.value.SignerCertificate.Subject)
      ) {
        problems.push(
          "foreign refusal SignerCertificate matched the candidate's own expected publisher",
        );
      }
    }
    return problems;
  },
);

const PublisherConfig = Schema.Struct({
  publisherName: Schema.Array(Schema.String),
});
const decodePublisherConfig = Schema.decodeUnknownEffect(PublisherConfig);

class MissingPublisher extends Schema.TaggedError<MissingPublisher>()("MissingPublisher", {
  reason: Schema.String,
}) {
  override get message(): string {
    return `app-update.yml publisher check failed: ${this.reason}`;
  }
}

// Reads the single expected publisherName from an installed app's resources/app-update.yml.
export const readSinglePublisher = Effect.fn("windowsAcceptance.readSinglePublisher")(function* (
  yamlText: string,
) {
  const parsed = yield* readUpdateConfig(yamlText).pipe(
    Effect.mapError((error) => new MissingPublisher({ reason: error.message })),
  );
  const decoded = yield* decodePublisherConfig(parsed).pipe(
    Effect.mapError(() => new MissingPublisher({ reason: "publisherName array is missing" })),
  );
  const first = decoded.publisherName[0]?.trim() ?? "";
  if (decoded.publisherName.length !== 1 || first === "") {
    return yield* new MissingPublisher({
      reason: "app-update.yml must list exactly one non-empty publisherName",
    });
  }
  return first;
});
