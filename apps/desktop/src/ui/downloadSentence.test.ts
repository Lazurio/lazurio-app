import { assert, describe, it } from "@effect/vitest";

import { downloadSentence } from "./downloadSentence.ts";

describe("downloadSentence", () => {
  it("fills the folder and the name", () => {
    assert.strictEqual(
      downloadSentence("Downloaded to {folder}: {name}", {
        phase: "saved",
        name: "notes.md",
        folder: "Downloads",
      }),
      "Downloaded to Downloads: notes.md",
    );
  });

  it("keeps names with replacement patterns and placeholders as they are", () => {
    assert.strictEqual(
      downloadSentence("Downloaded to {folder}: {name}", {
        phase: "saved",
        name: "price $& $1 {folder}.md",
        folder: "{name}",
      }),
      "Downloaded to {name}: price $& $1 {folder}.md",
    );
  });
});
