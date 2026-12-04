import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test computes the file's SHA-512 itself.
import * as NodeCrypto from "node:crypto";

import {
  atStart,
  decide,
  encodeInstalling,
  encodeReady,
  fileHas,
  INSTALL_WITHIN_MS,
  INSTALLING_FILE,
  READY_FILE,
} from "./StartInstall.ts";

const ready = Option.some({ version: "0.1.14", file: "C:/updater/setup.exe", sha512: "abc" });
const installing = Option.some({ from: "0.1.13", to: "0.1.14", at: 1_000_000, hidden: false });
const base = {
  running: "0.1.13",
  now: 1_002_000,
  installing: Option.none(),
  ready,
  readyChecked: true,
  notInstalled: Option.none(),
} as const;

describe("StartInstall.decide", () => {
  it("installs a newer ready update whose file checked out", () => {
    assert.deepStrictEqual(decide(base), { kind: "install", ready: Option.getOrThrow(ready) });
  });

  it("starts as usual without a usable newer update", () => {
    assert.strictEqual(decide({ ...base, ready: Option.none() }).kind, "start");
    assert.strictEqual(decide({ ...base, readyChecked: false }).kind, "start");
    // The version that runs, or an older one left from before: never back.
    assert.strictEqual(decide({ ...base, running: "0.1.14" }).kind, "start");
    assert.strictEqual(decide({ ...base, running: "0.1.15" }).kind, "start");
    // An install of it failed before: the person's Restart tries again, no start does.
    assert.strictEqual(decide({ ...base, notInstalled: Option.some("0.1.14") }).kind, "start");
  });

  it("knows an install a start began: under way, applied or not applied", () => {
    assert.deepStrictEqual(decide({ ...base, installing }), { kind: "wait" });
    assert.deepStrictEqual(decide({ ...base, installing, now: 1_000_000 + INSTALL_WITHIN_MS }), {
      kind: "wait",
    });
    assert.deepStrictEqual(decide({ ...base, installing, running: "0.1.14" }), {
      kind: "applied",
      hidden: false,
    });
    assert.deepStrictEqual(
      decide({
        ...base,
        installing: Option.some({ ...Option.getOrThrow(installing), hidden: true }),
        running: "0.1.14",
      }),
      { kind: "applied", hidden: true },
    );
    // Long after, or a clock that went back: the install did not finish.
    assert.deepStrictEqual(
      decide({ ...base, installing, now: 1_000_000 + INSTALL_WITHIN_MS + 1 }),
      { kind: "not-applied", version: "0.1.14" },
    );
    assert.deepStrictEqual(decide({ ...base, installing, now: 999_999 }), {
      kind: "not-applied",
      version: "0.1.14",
    });
  });
});

describe("StartInstall files", () => {
  it.effect("checks a file's SHA-512 and starts nothing it cannot run", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const installer = path.join(directory, "setup.exe");
      yield* fileSystem.writeFileString(installer, "not an installer");
      const sha512 = NodeCrypto.createHash("sha512").update("not an installer").digest("base64");
      assert.isTrue(yield* fileHas(installer, sha512));
      assert.isFalse(yield* fileHas(installer, "other"));
      assert.isFalse(yield* fileHas(path.join(directory, "missing.exe"), sha512));

      const paths = {
        readyPath: path.join(directory, READY_FILE),
        installingPath: path.join(directory, INSTALLING_FILE),
        notInstalledPath: path.join(directory, "update-not-installed.json"),
        running: "0.1.13",
        hidden: false,
      };
      // Nothing noted: a normal start.
      assert.strictEqual((yield* atStart(paths)).kind, "start");
      // A note whose file differs is dropped and starts nothing.
      yield* fileSystem.writeFileString(
        paths.readyPath,
        encodeReady({ version: "0.1.14", file: installer, sha512: "other" }),
      );
      assert.strictEqual((yield* atStart(paths)).kind, "start");
      assert.isFalse(yield* fileSystem.exists(paths.readyPath));
      // A file that checks out but does not run (no installer here): not applied, nothing left.
      yield* fileSystem.writeFileString(
        paths.readyPath,
        encodeReady({ version: "0.1.14", file: installer, sha512 }),
      );
      assert.deepStrictEqual(yield* atStart(paths), { kind: "not-applied", version: "0.1.14" });
      assert.isFalse(yield* fileSystem.exists(paths.installingPath));
      // An update that could not install before is never tried at a start again.
      yield* fileSystem.writeFileString(
        paths.notInstalledPath,
        JSON.stringify({ version: "0.1.14", reason: "failed" }),
      );
      assert.strictEqual((yield* atStart(paths)).kind, "start");
      // The new version after an install a start began: applied, both notes gone.
      yield* fileSystem.writeFileString(
        paths.installingPath,
        encodeInstalling({ from: "0.1.13", to: "0.1.14", at: 0, hidden: true }),
      );
      assert.deepStrictEqual(yield* atStart({ ...paths, running: "0.1.14" }), {
        kind: "applied",
        hidden: true,
      });
      assert.isFalse(yield* fileSystem.exists(paths.installingPath));
      assert.isFalse(yield* fileSystem.exists(paths.readyPath));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
