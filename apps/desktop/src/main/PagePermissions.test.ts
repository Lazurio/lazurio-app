import { assert, describe, it } from "@effect/vitest";

import {
  asksForMicrophone,
  microphoneRefused,
  noMicrophoneNotes,
  noteExpired,
  showsMicrophoneNote,
  tabActivated,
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

describe("PagePermissions microphone notes", () => {
  it("shows the front tab's sentence at once, and only once in a run", () => {
    const shown = microphoneRefused(noMicrophoneNotes, 1, 1);
    assert.isTrue(showsMicrophoneNote(shown, 1));
    const expired = noteExpired(shown, 1);
    assert.isFalse(showsMicrophoneNote(expired, 1));
    const again = microphoneRefused(expired, 1, 1);
    assert.isFalse(showsMicrophoneNote(again, 1));
  });

  it("keeps a background tab's sentence until that tab comes to the front", () => {
    const waiting = microphoneRefused(noMicrophoneNotes, 2, 1);
    assert.isFalse(showsMicrophoneNote(waiting, 1));
    assert.isFalse(showsMicrophoneNote(waiting, 2));
    // Long after the request, the person comes back to the tab.
    const back = tabActivated(waiting, 2);
    assert.isTrue(showsMicrophoneNote(back, 2));
    // A second request in the background before then gives no second sentence.
    assert.strictEqual(microphoneRefused(waiting, 2, 1), waiting);
  });

  it("never lets one tab's request take another's sentence", () => {
    const first = microphoneRefused(noMicrophoneNotes, 1, 1);
    // A background tab asks while the front tab's sentence shows.
    const overlap = microphoneRefused(first, 2, 1);
    assert.isTrue(showsMicrophoneNote(overlap, 1));
    // The front tab's timer ends: the background tab still waits.
    const expired = noteExpired(overlap, 1);
    assert.isFalse(showsMicrophoneNote(expired, 1));
    const second = tabActivated(expired, 2);
    assert.isTrue(showsMicrophoneNote(second, 2));
    // The first tab's old timer, ending late, leaves the second tab's sentence alone.
    assert.isTrue(showsMicrophoneNote(noteExpired(second, 1), 2));
    // Back on the first tab: it was told already.
    assert.isFalse(showsMicrophoneNote(tabActivated(second, 1), 1));
  });

  it("forgets a closed tab", () => {
    const waiting = microphoneRefused(noMicrophoneNotes, 2, 1);
    const closed = tabClosed(waiting, 2);
    assert.isFalse(closed.waiting.has(2));
    const shown = microphoneRefused(noMicrophoneNotes, 1, 1);
    assert.isFalse(showsMicrophoneNote(tabClosed(shown, 1), 1));
  });
});
