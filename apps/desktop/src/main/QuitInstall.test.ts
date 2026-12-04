import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  atStart,
  decide,
  encodeMarker,
  INSTALL_WITHIN_MS,
  MARKER_FILE,
  REOPEN_FILE,
  REQUEST_STALE_MS,
} from "./QuitInstall.ts";

const marker = Option.some({ from: "0.1.12", to: "0.1.13", at: 1_000_000 });

describe("QuitInstall.decide", () => {
  it("asks the installer to open the app for a start of the old version soon after the quit", () => {
    for (const later of [0, 2_000, 10_000, INSTALL_WITHIN_MS]) {
      assert.strictEqual(
        decide({ marker, running: "0.1.12", now: 1_000_000 + later, requestAge: Option.none() }),
        "reopen-after-install",
        String(later),
      );
    }
    // A second click while the installer runs asks again.
    assert.strictEqual(
      decide({ marker, running: "0.1.12", now: 1_004_000, requestAge: Option.some(2_000) }),
      "reopen-after-install",
    );
  });

  it("starts as usual without a quit's install, after it, or when it did not finish", () => {
    const start = (options: Partial<Parameters<typeof decide>[0]>) =>
      decide({ marker, running: "0.1.12", now: 1_002_000, requestAge: Option.none(), ...options });
    assert.strictEqual(start({ marker: Option.none() }), "start");
    // The new version, which the installer opened or the person did once it finished.
    assert.strictEqual(start({ running: "0.1.13" }), "start");
    // Long after the quit, or a clock that went back.
    assert.strictEqual(start({ now: 1_000_000 + INSTALL_WITHIN_MS + 1 }), "start");
    assert.strictEqual(start({ now: 999_999 }), "start");
    // A request the installer never took: the install did not finish.
    assert.strictEqual(start({ requestAge: Option.some(REQUEST_STALE_MS + 1) }), "start");
  });
});

describe("QuitInstall.atStart", () => {
  it.live("leaves the request during the install and clears both files otherwise", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const paths = {
        marker: path.join(directory, MARKER_FILE),
        reopen: path.join(directory, REOPEN_FILE),
        running: "0.1.12",
      };
      // No quit's install: nothing to do, nothing written.
      assert.strictEqual(yield* atStart(paths), "start");
      assert.isFalse(yield* fileSystem.exists(paths.reopen));

      const now = yield* Clock.currentTimeMillis;
      yield* fileSystem.writeFileString(
        paths.marker,
        encodeMarker({ from: "0.1.12", to: "0.1.13", at: now }),
      );
      assert.strictEqual(yield* atStart(paths), "reopen-after-install");
      assert.isTrue(yield* fileSystem.exists(paths.reopen));
      assert.isTrue(yield* fileSystem.exists(paths.marker));
      // A second click during the install asks again.
      assert.strictEqual(yield* atStart(paths), "reopen-after-install");

      // The new version starts: both files go.
      assert.strictEqual(yield* atStart({ ...paths, running: "0.1.13" }), "start");
      assert.isFalse(yield* fileSystem.exists(paths.reopen));
      assert.isFalse(yield* fileSystem.exists(paths.marker));

      // A marker that does not read is no install.
      yield* fileSystem.writeFileString(paths.marker, "not json");
      assert.strictEqual(yield* atStart(paths), "start");
      assert.isFalse(yield* fileSystem.exists(paths.marker));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
