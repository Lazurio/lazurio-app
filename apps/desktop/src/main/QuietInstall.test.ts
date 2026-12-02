import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  applied,
  encodeMarker,
  idleThreshold,
  mayInstallQuietly,
  stillCalm,
  QUIET_INSTALL_IDLE_SECONDS,
  takeMarker,
  type QuietConditions,
} from "./QuietInstall.ts";

const calm: QuietConditions = {
  platform: "win32",
  ready: Option.some("0.1.13"),
  leftForPerson: false,
  tried: false,
  windowsHidden: true,
  idleState: "idle",
  idleSeconds: QUIET_INSTALL_IDLE_SECONDS,
  threshold: QUIET_INSTALL_IDLE_SECONDS,
};

describe("QuietInstall.mayInstallQuietly", () => {
  it("installs on Windows when an update is ready, the windows are hidden and nobody used the computer for the threshold", () => {
    assert.isTrue(mayInstallQuietly(calm));
    assert.isTrue(mayInstallQuietly({ ...calm, idleState: "locked" }));
  });

  it("waits for anything that is not calm", () => {
    assert.isFalse(mayInstallQuietly({ ...calm, platform: "darwin" }));
    assert.isFalse(mayInstallQuietly({ ...calm, platform: "linux" }));
    assert.isFalse(mayInstallQuietly({ ...calm, ready: Option.none() }));
    assert.isFalse(mayInstallQuietly({ ...calm, windowsHidden: false }));
    assert.isFalse(mayInstallQuietly({ ...calm, idleState: "active" }));
    assert.isFalse(mayInstallQuietly({ ...calm, idleState: "unknown" }));
    assert.isFalse(mayInstallQuietly({ ...calm, idleSeconds: QUIET_INSTALL_IDLE_SECONDS - 1 }));
    assert.isFalse(
      mayInstallQuietly({ ...calm, idleState: "locked", idleSeconds: 60 }),
      "a screen locked a minute ago is not yet calm",
    );
  });

  it("does not try again a version that failed, was left for the person or already ran", () => {
    assert.isFalse(mayInstallQuietly({ ...calm, leftForPerson: true }));
    assert.isFalse(mayInstallQuietly({ ...calm, tried: true }));
  });
});

describe("QuietInstall.stillCalm", () => {
  it("holds only while the windows stay hidden and nobody used the computer", () => {
    assert.isTrue(stillCalm(calm));
    assert.isFalse(stillCalm({ ...calm, windowsHidden: false }));
    assert.isFalse(stillCalm({ ...calm, idleState: "active", idleSeconds: 0 }));
    assert.isFalse(stillCalm({ ...calm, idleSeconds: 3 }));
  });
});

describe("QuietInstall.idleThreshold", () => {
  it("is half an hour, and only a nightly build takes a shorter one for a trial", () => {
    assert.strictEqual(QUIET_INSTALL_IDLE_SECONDS, 1800);
    assert.strictEqual(idleThreshold("0.1.13", undefined), 1800);
    assert.strictEqual(idleThreshold("0.1.13", "60"), 1800);
    assert.strictEqual(idleThreshold("0.1.13-nightly.20261202.120", "60"), 60);
    assert.strictEqual(idleThreshold("0.1.13-nightly.20261202.120", undefined), 1800);
    for (const odd of ["0", "", "-5", "1e3", "ten", "9999999"]) {
      assert.strictEqual(idleThreshold("0.1.13-nightly.20261202.120", odd), 1800, odd);
    }
  });
});

describe("QuietInstall marker", () => {
  it.effect("is read once and removed, and tells whether the install applied", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const markerPath = (yield* Path.Path).join(directory, "quiet-install.json");
      assert.isTrue(Option.isNone(yield* takeMarker(markerPath)));
      yield* fileSystem.writeFileString(markerPath, encodeMarker({ from: "0.1.12", to: "0.1.13" }));
      const marker = yield* takeMarker(markerPath);
      assert.deepStrictEqual(Option.getOrUndefined(marker), { from: "0.1.12", to: "0.1.13" });
      assert.isFalse(yield* fileSystem.exists(markerPath));
      assert.isTrue(Option.isNone(yield* takeMarker(markerPath)));
      if (Option.isSome(marker)) {
        assert.isTrue(applied(marker.value, "0.1.13"));
        assert.isFalse(applied(marker.value, "0.1.12"));
      }
      yield* fileSystem.writeFileString(markerPath, "not json");
      assert.isTrue(Option.isNone(yield* takeMarker(markerPath)));
      assert.isFalse(yield* fileSystem.exists(markerPath));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
