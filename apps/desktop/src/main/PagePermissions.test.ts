import { assert, describe, it } from "@effect/vitest";

import {
  asksForMicrophone,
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
  it("counts a page as having room only from the width the whole sentence fits in", () => {
    for (const width of [0, 1, 12, 359, 479])
      assert.isFalse(roomForMicrophoneNote(width), `${width}`);
    for (const width of [480, 920, 1280]) assert.isTrue(roomForMicrophoneNote(width), `${width}`);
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
