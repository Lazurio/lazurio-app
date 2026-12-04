import { assert, describe, it } from "@effect/vitest";

import {
  asksForMicrophone,
  CLIPBOARD_AFTER_INPUT_MS,
  mayWriteClipboard,
  microphoneRefused,
  noMicrophoneNotes,
  noteExpired,
  roomForMicrophoneNote,
  settleMicrophoneNotes,
  showsMicrophoneNote,
  tabClosed,
} from "./PagePermissions.ts";

describe("PagePermissions.asksForMicrophone", () => {
  it("is about the microphone only for media with audio", () => {
    assert.isTrue(asksForMicrophone("media", { mediaTypes: ["audio"] }));
    assert.isTrue(asksForMicrophone("media", { mediaTypes: ["video", "audio"] }));
    assert.isFalse(asksForMicrophone("media", { mediaTypes: ["video"] }));
    assert.isFalse(asksForMicrophone("media", {}));
    assert.isFalse(asksForMicrophone("media", { mediaTypes: "audio" }));
    assert.isFalse(asksForMicrophone("notifications", { mediaTypes: ["audio"] }));
    assert.isFalse(asksForMicrophone("geolocation", {}));
  });
});

describe("PagePermissions.roomForMicrophoneNote", () => {
  it("needs a page wide enough for the whole sentence", () => {
    for (const pageWidth of [0, 1, 12, 359, 479]) {
      assert.isFalse(roomForMicrophoneNote({ pageWidth, heightBelowBar: 600 }), `${pageWidth}`);
    }
    for (const pageWidth of [480, 920, 1280]) {
      assert.isTrue(roomForMicrophoneNote({ pageWidth, heightBelowBar: 600 }), `${pageWidth}`);
    }
  });

  it("needs room below the top bar for the tabs and the whole row", () => {
    for (const heightBelowBar of [0, 40, 41, 95]) {
      assert.isFalse(
        roomForMicrophoneNote({ pageWidth: 920, heightBelowBar }),
        `${heightBelowBar}`,
      );
    }
    assert.isTrue(roomForMicrophoneNote({ pageWidth: 920, heightBelowBar: 96 }));
    // A window 136 pixels tall with Agent Desktop's bar of 40 over it has just the room it needs.
    assert.isTrue(roomForMicrophoneNote({ pageWidth: 920, heightBelowBar: 136 - 40 }));
    assert.isFalse(roomForMicrophoneNote({ pageWidth: 920, heightBelowBar: 120 - 40 }));
  });
});

describe("PagePermissions microphone notes", () => {
  it("shows the seen tab's sentence at once, and only once it has shown for its whole time", () => {
    const shown = microphoneRefused(noMicrophoneNotes, 1, 1);
    assert.strictEqual(shown.showing, 1);
    const told = noteExpired(shown, 1);
    assert.isFalse(showsMicrophoneNote(told));
    assert.strictEqual(microphoneRefused(told, 1, 1), told);
  });

  it("keeps a background tab's sentence until that tab comes to the front", () => {
    const waiting = microphoneRefused(noMicrophoneNotes, 2, 1);
    assert.isFalse(showsMicrophoneNote(waiting));
    // Long after the request, the person comes back to the tab.
    assert.strictEqual(settleMicrophoneNotes(waiting, 2).showing, 2);
    // A second request in the background before then gives no second sentence.
    assert.strictEqual(microphoneRefused(waiting, 2, 1), waiting);
  });

  it("never lets one tab's request take another's sentence", () => {
    const first = microphoneRefused(noMicrophoneNotes, 1, 1);
    const overlap = microphoneRefused(first, 2, 1);
    assert.strictEqual(overlap.showing, 1);
    const expired = noteExpired(overlap, 1);
    const second = settleMicrophoneNotes(expired, 2);
    assert.strictEqual(second.showing, 2);
    // The first tab's old timer, ending late, leaves the second tab's sentence alone.
    assert.strictEqual(noteExpired(second, 1).showing, 2);
    // Back on the first tab: it was told already.
    assert.isFalse(showsMicrophoneNote(settleMicrophoneNotes(noteExpired(second, 2), 1)));
  });

  it("waits while nothing can be seen: no room for the page, a hidden or minimized window", () => {
    // Refused while the status column takes the whole width: nothing to see, so it waits.
    const unseen = microphoneRefused(noMicrophoneNotes, 1, undefined);
    assert.isFalse(showsMicrophoneNote(unseen));
    assert.isFalse(unseen.told.has(1));
    // The window widens or the column closes: the sentence shows.
    const shown = settleMicrophoneNotes(unseen, 1);
    assert.strictEqual(shown.showing, 1);
    // The column opens again before its time is up: it waits again, not told.
    const hidden = settleMicrophoneNotes(shown, undefined);
    assert.isFalse(showsMicrophoneNote(hidden));
    assert.isFalse(hidden.told.has(1));
    assert.isTrue(hidden.waiting.has(1));
    // A timer of the hidden sentence, ending late, tells nothing.
    assert.strictEqual(noteExpired(hidden, 1), hidden);
    // Seen again: it shows for its whole time once more.
    assert.strictEqual(settleMicrophoneNotes(hidden, 1).showing, 1);
  });

  it("forgets a closed tab", () => {
    const waiting = microphoneRefused(noMicrophoneNotes, 2, 1);
    assert.isFalse(tabClosed(waiting, 2).waiting.has(2));
    const shown = microphoneRefused(noMicrophoneNotes, 1, 1);
    assert.isFalse(showsMicrophoneNote(tabClosed(shown, 1)));
  });
});

describe("the one permission a page gets", () => {
  it("lets a page write only within five seconds of a person's click or key in it", () => {
    const write = (sinceInput: number | undefined) =>
      mayWriteClipboard("clipboard-sanitized-write", {
        address: "https://launchpad.env.example.lazurio.io/",
        isMainFrame: true,
        sinceInput,
      });
    assert.isTrue(write(0));
    assert.isTrue(write(CLIPBOARD_AFTER_INPUT_MS));
    assert.isFalse(write(CLIPBOARD_AFTER_INPUT_MS + 1));
    assert.isFalse(write(undefined));
    assert.isFalse(write(-1));
  });

  it("lets a page of Lazurio write text to the clipboard from its main frame", () => {
    for (const address of [
      "https://launchpad.env.example.lazurio.io/onboarding",
      "https://dashboard.lazurio.ai/home",
      "https://notes.example.lazurio.app/",
      "https://launchpad.env.example.lazurio.io",
    ]) {
      assert.isTrue(
        mayWriteClipboard("clipboard-sanitized-write", {
          address,
          isMainFrame: true,
          sinceInput: 100,
        }),
        address,
      );
    }
  });

  it("refuses reading, subframes, pages outside Lazurio and every other permission", () => {
    const lazurio = "https://launchpad.env.example.lazurio.io/";
    assert.isFalse(
      mayWriteClipboard("clipboard-read", { address: lazurio, isMainFrame: true, sinceInput: 100 }),
    );
    assert.isFalse(
      mayWriteClipboard("deprecated-sync-clipboard-read", {
        address: lazurio,
        isMainFrame: true,
        sinceInput: 100,
      }),
    );
    assert.isFalse(
      mayWriteClipboard("clipboard-sanitized-write", {
        address: lazurio,
        isMainFrame: false,
        sinceInput: 100,
      }),
    );
    for (const permission of ["media", "notifications", "geolocation", "fullscreen", "unknown"]) {
      assert.isFalse(
        mayWriteClipboard(permission, { address: lazurio, isMainFrame: true, sinceInput: 100 }),
      );
    }
    for (const address of [
      "https://github.com/login",
      "http://launchpad.env.example.lazurio.io/",
      "https://evil-lazurio.io/",
      "https://lazurio.io.example.com/",
      "https://other.lazurio.ai/",
      "http://127.0.0.1:8080/",
      "lazurio-app://shell/index.html",
      "not an address",
      undefined,
    ]) {
      assert.isFalse(
        mayWriteClipboard("clipboard-sanitized-write", {
          address,
          isMainFrame: true,
          sinceInput: 100,
        }),
        String(address),
      );
    }
  });
});
