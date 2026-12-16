import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  buildMatrix,
  encodeBuildMatrix,
  latestNightly,
  planNightly,
  planStable,
  runsByItself,
} from "./release-plan.ts";

const NOW = Date.parse("2026-11-16T03:08:00Z");
// Release dates as GitHub gives them, a number of hours before NOW.
const HOURS_AGO: Readonly<Record<number, string>> = {
  0: "2026-11-16T03:08:00Z",
  1: "2026-11-16T02:08:00Z",
  2: "2026-11-16T01:08:00Z",
  5: "2026-11-15T22:08:00Z",
  7: "2026-11-15T20:08:00Z",
  20: "2026-11-15T07:08:00Z",
  30: "2026-11-14T21:08:00Z",
  100: "2026-11-12T03:08:00Z",
};
const hoursAgo = (hours: number): string => HOURS_AGO[hours] ?? "";
const nightly = (base = "0.1.0") => ({
  scheduled: true,
  publishing: true,
  baseVersion: base,
  nowMs: NOW,
  date: "20261116",
  runNumber: 42,
  sha: "a".repeat(40),
  aheadOfLatestNightly: () => Effect.succeed(true),
});

describe("planNightly", () => {
  // Without a published nightly, every schedule would otherwise test and build the app.
  it.effect("plans nothing on a schedule while nightly publishing is off, but builds by hand", () =>
    Effect.gen(function* () {
      const off = { ...nightly(), publishing: false, releases: [] };
      assert.isFalse((yield* planNightly(off)).release);
      assert.isTrue((yield* planNightly({ ...off, scheduled: false })).release);
    }),
  );

  it.effect("releases the first nightly with T3 Code's version shape", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* planNightly({ ...nightly(), releases: [] }), {
        release: true,
        channel: "nightly",
        version: "0.1.0-nightly.20261116.42",
        ref: "a".repeat(40),
      });
    }),
  );

  it.effect("waits six hours after the latest nightly on a schedule", () =>
    Effect.gen(function* () {
      const recent = [{ tag: "v0.1.0-nightly.20261115.40", publishedAt: hoursAgo(5) }];
      assert.isFalse((yield* planNightly({ ...nightly(), releases: recent })).release);
      const older = [{ tag: "v0.1.0-nightly.20261115.30", publishedAt: hoursAgo(7) }];
      assert.isTrue((yield* planNightly({ ...nightly(), releases: older })).release);
    }),
  );

  it.effect("skips a schedule without new commits, but not a run by hand", () =>
    Effect.gen(function* () {
      const releases = [{ tag: "v0.1.0-nightly.20261115.30", publishedAt: hoursAgo(7) }];
      const quiet = { ...nightly(), releases, aheadOfLatestNightly: () => Effect.succeed(false) };
      assert.isFalse((yield* planNightly(quiet)).release);
      assert.isTrue((yield* planNightly({ ...quiet, scheduled: false })).release);
    }),
  );

  it.effect("refuses a base version that is already stable, or that is no X.Y.Z", () =>
    Effect.gen(function* () {
      const releases = [{ tag: "v0.1.0", publishedAt: hoursAgo(30) }];
      const stable = yield* planNightly({ ...nightly(), releases }).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(stable));
      const beta = yield* planNightly({ ...nightly("0.1.0-beta.1"), releases: [] }).pipe(
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(beta));
    }),
  );
});

describe("planStable", () => {
  const releases = [
    { tag: "v0.1.0-nightly.20261115.30", publishedAt: hoursAgo(20) },
    { tag: "v0.1.0-nightly.20261116.41", publishedAt: hoursAgo(2) },
    { tag: "v0.0.9", publishedAt: hoursAgo(100) },
  ];
  const tag = "v0.1.0-nightly.20261116.41";
  const runSha = "a".repeat(40);
  const stable = {
    releases,
    runRef: `refs/tags/${tag}`,
    runSha,
    commitOf: () => Effect.succeed(runSha),
    hasNotes: () => Effect.succeed(true),
  };

  it.effect("promotes the latest nightly only on its exact tag and commit", () =>
    Effect.gen(function* () {
      const commitOf = (selected: string) => {
        assert.strictEqual(selected, tag);
        return Effect.succeed(runSha);
      };
      assert.deepStrictEqual(yield* planStable({ ...stable, commitOf }), {
        release: true,
        channel: "stable",
        version: "0.1.0",
        ref: runSha,
      });
    }),
  );

  it.effect("refuses a different nightly on the same commit, a branch or a missing tag ref", () =>
    Effect.gen(function* () {
      for (const runRef of [
        "refs/tags/v0.1.0-nightly.20261115.30",
        `refs/heads/${tag}`,
        "refs/heads/main",
        tag,
        "",
      ]) {
        const result = yield* planStable({ ...stable, runRef }).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(result), runRef);
      }
    }),
  );

  it.effect("refuses a different or incomplete commit even with the right tag", () =>
    Effect.gen(function* () {
      for (const sha of ["b".repeat(40), ""]) {
        const result = yield* planStable({ ...stable, runSha: sha }).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(result));
      }
      for (const sha of ["", "a".repeat(7)]) {
        const result = yield* planStable({
          ...stable,
          runSha: sha,
          commitOf: () => Effect.succeed(sha),
        }).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(result));
      }
    }),
  );

  it.effect("refuses without a nightly, or when that version is already stable", () =>
    Effect.gen(function* () {
      const none = yield* planStable({ ...stable, releases: [] }).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(none));
      const done = [...releases, { tag: "v0.1.0", publishedAt: hoursAgo(1) }];
      const again = yield* planStable({ ...stable, releases: done }).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(again));
    }),
  );

  // A published release is never edited: v0.1.1 went out without its notes.
  it.effect("refuses a commit without the release's own notes", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const without = (version: string) => {
        asked.push(version);
        return Effect.succeed(false);
      };
      const exit = yield* planStable({ ...stable, hasNotes: without }).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
      assert.deepStrictEqual(asked, ["0.1.0"]);
    }),
  );
});

describe("latestNightly", () => {
  it("picks the newest published nightly and ignores other tags", () => {
    const latest = latestNightly([
      { tag: "v0.1.0", publishedAt: hoursAgo(0) },
      { tag: "v0.1.0-nightly.20261115.30", publishedAt: hoursAgo(20) },
      { tag: "v0.2.0-nightly.20261116.41", publishedAt: hoursAgo(2) },
    ]);
    assert.strictEqual(latest?.tag, "v0.2.0-nightly.20261116.41");
  });
});

describe("runsByItself", () => {
  it("counts the schedule and the run after CI, not a run by hand", () => {
    assert.isTrue(runsByItself("schedule"));
    assert.isTrue(runsByItself("workflow_run"));
    assert.isFalse(runsByItself("workflow_dispatch"));
    assert.isFalse(runsByItself("push"));
  });
});

describe("buildMatrix", () => {
  it("builds Windows in the matrix only for a nightly; a stable Windows build signs on its own", () => {
    assert.deepStrictEqual(
      buildMatrix("nightly").map((entry) => entry.name),
      ["win-x64", "mac-arm64", "mac-x64"],
    );
    assert.deepStrictEqual(
      buildMatrix("stable").map((entry) => entry.name),
      ["mac-arm64", "mac-x64"],
    );
  });

  it.effect("writes the matrix as one line of JSON for $GITHUB_OUTPUT", () =>
    Effect.gen(function* () {
      const line = yield* encodeBuildMatrix(buildMatrix("nightly"));
      assert.notInclude(line, "\n");
      assert.include(line, '"name":"win-x64"');
    }),
  );

  it("keeps each Mac build on its runner and targets as before", () => {
    assert.deepStrictEqual(buildMatrix("stable"), [
      { name: "mac-arm64", os: "macos-15", targets: "--mac dmg zip --arm64" },
      { name: "mac-x64", os: "macos-15-intel", targets: "--mac dmg zip --x64" },
    ]);
  });
});
