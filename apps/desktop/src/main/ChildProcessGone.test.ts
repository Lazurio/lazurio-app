import { assert, describe, it } from "@effect/vitest";

import { logEntry } from "./ChildProcessGone.ts";

describe("a Chromium process that ended", () => {
  it("keeps only the type, the reason and the exit code", () => {
    // Electron's details carry more, such as a utility's name; none of it is kept.
    const details = {
      type: "GPU",
      reason: "crashed",
      exitCode: -1073741819,
      serviceName: "gpu",
      name: "GPU process",
    };
    assert.deepStrictEqual(logEntry(details), {
      type: "GPU",
      reason: "crashed",
      exitCode: -1073741819,
    });
  });

  it("says nothing of a clean exit", () => {
    assert.isUndefined(logEntry({ type: "Utility", reason: "clean-exit", exitCode: 0 }));
  });
});
