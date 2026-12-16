import { assert, describe, it } from "@effect/vitest";

import { installerNote } from "./UpdatingWindow.ts";

describe("UpdatingWindow.installerNote", () => {
  it("writes each sentence as a line ended by CRLF, in UTF-16LE without a BOM", () => {
    const note = installerNote("Lazurio App se aktualizuje", "Za chvíli se otevře sama.");
    // NSIS's FileReadUTF16LE reads it line by line (build/installer.nsh).
    assert.notStrictEqual(note[0], 0xff);
    assert.strictEqual(
      new TextDecoder("utf-16le").decode(note),
      "Lazurio App se aktualizuje\r\nZa chvíli se otevře sama.\r\n",
    );
  });
});
