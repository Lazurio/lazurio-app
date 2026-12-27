import { externalImage, rasterType } from "./SaveImage.ts";
import { assert, describe, it } from "@effect/vitest";

import { contextMenuItems, type ContextMenuPlace } from "./ContextMenu.ts";

const nothing: ContextMenuPlace = {
  isEditable: false,
  selectionText: "",
  linkURL: "",
  editFlags: { canCut: false, canCopy: false, canPaste: false, canSelectAll: false },
};

const kinds = (place: Partial<ContextMenuPlace>) =>
  contextMenuItems({ ...nothing, ...place }).map((item) =>
    "enabled" in item ? `${item.kind}:${item.enabled}` : item.kind,
  );

describe("the menu of a right-click on a page", () => {
  it("gives a field Cut, Copy, Paste and Select all, as the field allows", () => {
    assert.deepStrictEqual(
      kinds({
        isEditable: true,
        editFlags: { canCut: false, canCopy: false, canPaste: true, canSelectAll: true },
      }),
      ["cut:false", "copy:false", "paste:true", "separator", "selectAll:true"],
    );
  });

  it("gives selected text Copy, and nothing else on a plain page", () => {
    assert.deepStrictEqual(kinds({ selectionText: "gh auth login" }), ["copy:true"]);
    assert.deepStrictEqual(kinds({ selectionText: "  \n" }), []);
    assert.deepStrictEqual(kinds({}), []);
  });

  it("copies a link's address, and opens only a link outside Lazurio in the browser", () => {
    assert.deepStrictEqual(kinds({ linkURL: "https://github.com/settings/tokens" }), [
      "copyLink",
      "openLink",
    ]);
    // A page of Lazurio opens in the window, never in the browser from here.
    assert.deepStrictEqual(kinds({ linkURL: "https://launchpad.env.example.lazurio.io/files" }), [
      "copyLink",
    ]);
    // Nothing for an address the window would never open.
    for (const linkURL of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "https://user:secret@example.com/",
      "lazurio-app://shell/index.html",
      "not an address",
    ]) {
      assert.deepStrictEqual(kinds({ linkURL }), [], linkURL);
    }
  });

  it("puts a link's items after the field's, apart", () => {
    assert.deepStrictEqual(
      kinds({
        isEditable: true,
        linkURL: "https://example.com/",
        editFlags: { canCut: true, canCopy: true, canPaste: true, canSelectAll: true },
      }),
      [
        "cut:true",
        "copy:true",
        "paste:true",
        "separator",
        "selectAll:true",
        "separator",
        "copyLink",
        "openLink",
      ],
    );
  });

  it("offers nothing that gives a page more power", () => {
    const every = contextMenuItems({
      isEditable: true,
      selectionText: "x",
      linkURL: "https://example.com/",
      editFlags: { canCut: true, canCopy: true, canPaste: true, canSelectAll: true },
    }).map((item) => item.kind);
    for (const kind of every) {
      assert.include(
        ["cut", "copy", "paste", "selectAll", "copyLink", "openLink", "separator"],
        kind,
      );
    }
  });
});

describe("saving a displayed external image", () => {
  const page = "https://t3code.env.example.lazurio.io/thread";
  const image = "https://images.example.test/photo.png";
  it("only offers HTTPS images without credentials from the Chat main page", () => {
    assert.isTrue(externalImage(page, image));
    for (const address of [
      "file:///file.png",
      "data:image/png;base64,AA==",
      "http://images.example.test/a",
      "https://user:pass@images.example.test/a",
      "https://images.example.test:8888/a",
      page,
    ]) {
      assert.isFalse(externalImage(page, address));
    }
    for (const owner of [
      "https://example.test/",
      "https://auth.lazurio.ai/",
      "https://t3code.env.example.lazurio.io/oauth2/callback",
      "https://t3code.env.example.lazurio.io.example.test/",
      "https://notes.env.example.lazurio.io/",
    ]) {
      assert.isFalse(externalImage(owner, image));
    }
  });
  it("requires a matching raster signature and MIME type", () => {
    const bytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
    assert.isTrue(rasterType(bytes, "image/png"));
    assert.isFalse(rasterType(bytes, "text/html"));
    assert.isFalse(rasterType(bytes, "image/jpeg"));
    assert.isFalse(rasterType(new TextEncoder().encode("<html>sign in</html>"), "image/png"));
    assert.isFalse(rasterType(new TextEncoder().encode("<svg />"), "image/svg+xml"));
  });
});
