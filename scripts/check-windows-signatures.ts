// Only the signing job reads AZURE_SIGNING_PUBLISHER. Its output binds the configured name
// to the verified installer. Recheck before launch and against the installed copy in Z1.
// Logs contain only paths and status.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import {
  bindPublisher,
  matchesInstaller,
  verifiedPublisher,
  readListing,
  readUpdateConfig,
  requiredWindowsFiles,
  signatureProblems,
  signedFilesFrom,
  updateConfigProblems,
} from "./lib/windows-signature.ts";

class UnsignedBuild extends Schema.TaggedError<UnsignedBuild>()("UnsignedBuild", {
  problems: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `the Windows build is not signed as expected:\n${this.problems.join("\n")}`;
  }
}

const program = Effect.gen(function* () {
  const stage = yield* Config.Literals(["unpacked", "installer", "installed"], "WINDOWS_STAGE");
  const sha256 = yield* Config.String("WINDOWS_INSTALLER_SHA256");
  const binding =
    stage === "unpacked" ? undefined : yield* Config.String("WINDOWS_PUBLISHER_BINDING");
  const mismatch = new UnsignedBuild({
    problems: ["installer or publisher does not match the signing job"],
  });
  if (stage === "installer") {
    const subject = yield* Config.String("WINDOWS_INSTALLER_SUBJECT");
    if (!matchesInstaller(binding, { sha256, subject })) return yield* mismatch;
    return;
  }
  const listing = yield* Config.String("WINDOWS_SIGNATURES");
  const releaseDir = yield* Config.String("WINDOWS_RELEASE_DIR");
  const installDir = yield* Config.String("WINDOWS_INSTALL_DIR");
  const version = yield* Config.String("RELEASE_VERSION");
  const owner = yield* Config.String("UPDATE_FEED_OWNER");
  const repo = yield* Config.String("UPDATE_FEED_REPO");
  const fs = yield* FileSystem.FileSystem;
  const listed = yield* readListing(yield* fs.readFileString(listing));
  const mapped = signedFilesFrom(Array.isArray(listed) ? listed : [listed], {
    release: releaseDir,
    installed: installDir,
  });
  // The installed app's own copy, the one its updater reads, never one named apart from it.
  const updateConfigText = yield* fs.readFileString(
    `${installDir.replace(/[\\/]+$/, "")}\\resources\\app-update.yml`,
  );
  const updateConfig = yield* readUpdateConfig(updateConfigText);
  const installers = mapped.files.filter(
    (file) => file.path === `release/Lazurio-App-Setup-${version}.exe`,
  );
  const subject = installers[0]?.subject;
  if (installers.length !== 1 || !subject) return yield* mismatch;
  const installer = { sha256, subject };
  const publisher =
    stage === "unpacked"
      ? yield* Config.String("AZURE_SIGNING_PUBLISHER")
      : verifiedPublisher(binding, installer, updateConfig);
  if (!publisher) return yield* mismatch;
  const problems = new Set([
    ...mapped.problems,
    ...signatureProblems({
      expectedPublisher: publisher,
      // electron-builder writes the uninstaller only into the installer, never into win-unpacked.
      required: requiredWindowsFiles(version).filter(
        (path) => stage === "installed" || path !== "installed/Uninstall Lazurio App.exe",
      ),
      files: mapped.files,
    }),
    ...updateConfigProblems({
      expectedPublisher: publisher,
      feed: { owner, repo },
      config: updateConfig,
    }),
  ]);
  for (const file of mapped.files) yield* Effect.logInfo(`${file.path}: status ${file.status}`);
  if (problems.size > 0) return yield* new UnsignedBuild({ problems: [...problems] });
  if (stage === "unpacked") {
    const proof = bindPublisher(publisher, installer);
    if (!proof) return yield* mismatch;
    const output = yield* Config.String("GITHUB_OUTPUT");
    yield* fs.writeFileString(output, `publisher=${proof}\n`, { flag: "a" });
  }
  yield* Effect.logInfo(`all ${mapped.files.length} files and app-update.yml are as expected`);
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
