// @effect-diagnostics-next-line nodeBuiltinImport:off - Tests temporary userData creation and removal.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Builds nested test paths inside temporary userData.
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { REMOVE_USER_DATA_OPTIONS, removeUserData, temporaryUserData } from "./user-data.ts";

describe("e2e user-data cleanup", () => {
  it("passes bounded EPERM/EBUSY retry options to rmSync", () => {
    const calls: Array<{ path: string; options: NodeFS.RmOptions }> = [];
    removeUserData(undefined, (path, options) => {
      calls.push({ path, options });
    });
    assert.deepStrictEqual(calls, []);

    removeUserData("/tmp/example-user-data", (path, options) => {
      calls.push({ path, options });
    });
    assert.deepStrictEqual(calls, [
      {
        path: "/tmp/example-user-data",
        options: REMOVE_USER_DATA_OPTIONS,
      },
    ]);
    assert.strictEqual(REMOVE_USER_DATA_OPTIONS.recursive, true);
    assert.strictEqual(REMOVE_USER_DATA_OPTIONS.force, true);
    assert.isAtLeast(REMOVE_USER_DATA_OPTIONS.maxRetries, 5);
    assert.isAtMost(REMOVE_USER_DATA_OPTIONS.maxRetries, 20);
    assert.isAbove(REMOVE_USER_DATA_OPTIONS.retryDelay, 0);
  });

  it("removes a nested temporary userData directory and ignores missing paths", () => {
    const dir = temporaryUserData();
    const nested = NodePath.join(dir, "Cache", "Cache_Data");
    NodeFS.mkdirSync(nested, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(nested, "data_0"), "cached");

    removeUserData(dir);
    assert.strictEqual(NodeFS.existsSync(dir), false);

    // Calling again on the already-removed directory does not throw.
    removeUserData(dir);
  });
});
