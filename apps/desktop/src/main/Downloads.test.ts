import { assert, describe, it } from "@effect/vitest";

import { closesTab, noteOf } from "./Downloads.ts";

describe("Downloads", () => {
  it("closes only a tab a page opened that never showed a page", () => {
    assert.isTrue(closesTab({ fromPage: true, shown: false }));
    assert.isFalse(closesTab({ fromPage: true, shown: true }));
    assert.isFalse(closesTab({ fromPage: false, shown: false }));
    assert.isFalse(closesTab(undefined));
  });

  it("says where the file goes and that it is there, by the folder's name only", () => {
    assert.deepStrictEqual(noteOf("progressing", "notes.md", "/Users/a/Downloads/notes.md"), {
      phase: "saving",
      name: "notes.md",
      folder: "Downloads",
    });
    assert.deepStrictEqual(noteOf("completed", "notes.md", "C:\\Users\\a\\Downloads\\notes.md"), {
      phase: "saved",
      name: "notes.md",
      folder: "Downloads",
    });
    assert.deepStrictEqual(noteOf("interrupted", "notes.md", "/tmp/x/notes.md"), {
      phase: "failed",
      name: "notes.md",
      folder: "x",
    });
  });

  it("says nothing after a cancel or before a folder was chosen", () => {
    assert.isUndefined(noteOf("cancelled", "notes.md", "/Users/a/Downloads/notes.md"));
    assert.isUndefined(noteOf("progressing", "notes.md", ""));
    assert.isUndefined(noteOf("cancelled", "notes.md", ""));
  });
});
