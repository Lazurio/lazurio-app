// CLI helper called by apps/desktop/trial/signed-acceptance.ps1 so that ASAR version extraction,
// exact candidate identity checks, preserved data checks, and refusal log parsing all run through
// Effect Schema and share the exact unit-tested implementation (scripts/lib/windows-acceptance.ts).
// @effect-diagnostics-next-line nodeBuiltinImport:off - SHA-256 digest of installed binaries.
import * as NodeCrypto from "node:crypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  candidateIdentityProblems,
  keystoreCheckProblems,
  markerContentProblems,
  readAsarPackageVersion,
  readSinglePublisher,
  readSourceVersion,
  refusalLogProblems,
  updateSettingsChannelProblems,
} from "./lib/windows-acceptance.ts";

class AcceptanceCheckFailed extends Schema.TaggedError<AcceptanceCheckFailed>()(
  "AcceptanceCheckFailed",
  { problems: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `Windows acceptance check failed:\n${this.problems.join("\n")}`;
  }
}

const sha256Of = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const installedPublisher = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const exePath = yield* Config.String("ACCEPTANCE_EXE");
  const configPath = path.join(path.dirname(exePath), "resources", "app-update.yml");
  return yield* readSinglePublisher(yield* fs.readFileString(configPath));
});

const publisherDigest = (name: string) => sha256Of(new TextEncoder().encode(name));

const program = Effect.gen(function* () {
  const mode = yield* Config.Literals(
    ["asar-version", "publisher", "identity", "keystore", "marker", "updates-channel", "refusal"],
    "ACCEPTANCE_MODE",
  );
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (mode === "asar-version") {
    const exePath = yield* Config.String("ACCEPTANCE_EXE");
    const asarPath = path.join(path.dirname(exePath), "resources", "app.asar");
    const installerName = yield* Config.String("ACCEPTANCE_INSTALLER_NAME");
    const version = yield* readSourceVersion(yield* fs.readFile(asarPath), installerName);
    yield* Console.log(version);
    return;
  }

  if (mode === "publisher") {
    yield* Console.log(publisherDigest(yield* installedPublisher));
    return;
  }

  if (mode === "identity") {
    const exePath = yield* Config.String("ACCEPTANCE_EXE");
    const expectedVersion = yield* Config.String("ACCEPTANCE_EXPECTED_VERSION");
    const expectedExeSha256 = yield* Config.String("ACCEPTANCE_EXPECTED_EXE_SHA256");
    const expectedAsarSha256 = yield* Config.String("ACCEPTANCE_EXPECTED_ASAR_SHA256");
    const asarPath = path.join(path.dirname(exePath), "resources", "app.asar");
    const exeBytes = yield* fs.readFile(exePath);
    const asarBytes = yield* fs.readFile(asarPath);
    const actualVersion = yield* readAsarPackageVersion(asarBytes);
    const problems = candidateIdentityProblems({
      expectedVersion,
      expectedExeSha256,
      expectedAsarSha256,
      actualVersion,
      actualExeSha256: sha256Of(exeBytes),
      actualAsarSha256: sha256Of(asarBytes),
    });
    if (problems.length > 0) return yield* new AcceptanceCheckFailed({ problems: [...problems] });
    return;
  }

  if (mode === "keystore") {
    const file = yield* Config.String("ACCEPTANCE_FILE");
    const expectedVersion = yield* Config.String("ACCEPTANCE_EXPECTED_VERSION");
    const expectedResult = yield* Config.Literals(
      ["created", "opened"],
      "ACCEPTANCE_EXPECTED_RESULT",
    );
    const text = yield* fs.readFileString(file);
    const problems = yield* keystoreCheckProblems({ text, expectedVersion, expectedResult });
    if (problems.length > 0) return yield* new AcceptanceCheckFailed({ problems: [...problems] });
    return;
  }

  if (mode === "marker") {
    const file = yield* Config.String("ACCEPTANCE_FILE");
    const expected = yield* Config.String("ACCEPTANCE_EXPECTED_CONTENT");
    const actual = (yield* fs.exists(file)) ? yield* fs.readFileString(file) : null;
    const problems = markerContentProblems({ expected, actual });
    if (problems.length > 0) return yield* new AcceptanceCheckFailed({ problems: [...problems] });
    return;
  }

  if (mode === "updates-channel") {
    const file = yield* Config.String("ACCEPTANCE_FILE");
    const expectedChannel = yield* Config.Literals(
      ["latest", "nightly"],
      "ACCEPTANCE_EXPECTED_CHANNEL",
    );
    const text = yield* fs.readFileString(file);
    const problems = yield* updateSettingsChannelProblems({ text, expectedChannel });
    if (problems.length > 0) return yield* new AcceptanceCheckFailed({ problems: [...problems] });
    return;
  }

  const kind = yield* Config.Literals(["unsigned", "foreign"], "ACCEPTANCE_REFUSAL_KIND");
  const expectedVersion = yield* Config.String("ACCEPTANCE_EXPECTED_VERSION");
  const expectedPublisher = yield* installedPublisher;
  const expectedHash = yield* Config.String("ACCEPTANCE_EXPECTED_PUBLISHER_SHA256");
  if (publisherDigest(expectedPublisher) !== expectedHash) {
    return yield* new AcceptanceCheckFailed({ problems: ["installed publisher changed"] });
  }
  const stdoutFile = yield* Config.String("ACCEPTANCE_STDOUT");
  const stderrFile = yield* Config.String("ACCEPTANCE_STDERR");
  const stdoutText = (yield* fs.exists(stdoutFile)) ? yield* fs.readFileString(stdoutFile) : "";
  const stderrText = (yield* fs.exists(stderrFile)) ? yield* fs.readFileString(stderrFile) : "";
  const problems = yield* refusalLogProblems({
    kind,
    expectedVersion,
    expectedPublisher,
    expectedPid: yield* Config.String("ACCEPTANCE_EXPECTED_PID"),
    logText: stderrText,
    stdoutText,
  });
  if (problems.length > 0) return yield* new AcceptanceCheckFailed({ problems: [...problems] });
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
