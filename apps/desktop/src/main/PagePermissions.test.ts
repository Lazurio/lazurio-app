import { assert, describe, it } from "@effect/vitest";

import {
  asksForMicrophone,
  CLIPBOARD_AFTER_INPUT_MS,
  mayWriteClipboard,
  microphoneOrigin,
} from "./PagePermissions.ts";

describe("writing to the clipboard", () => {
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

describe("asksForMicrophone", () => {
  it("is a request for media with audio, alone or with video", () => {
    assert.isTrue(asksForMicrophone("media", { mediaTypes: ["audio"] }));
    assert.isTrue(asksForMicrophone("media", { mediaTypes: ["video", "audio"] }));
  });

  it("is no request for the camera alone, nor for anything else", () => {
    assert.isFalse(asksForMicrophone("media", { mediaTypes: ["video"] }));
    assert.isFalse(asksForMicrophone("media", {}));
    assert.isFalse(asksForMicrophone("media", { mediaTypes: "audio" }));
    assert.isFalse(asksForMicrophone("notifications", { mediaTypes: ["audio"] }));
  });
});

describe("microphone input", () => {
  it("binds an audio-only request to the current HTTPS application and main frame", () => {
    const address = "https://t3code.env.example.lazurio.io/thread";
    const request = {
      requestingUrl: address,
      securityOrigin: new URL(address).origin,
      isMainFrame: true,
      mediaTypes: ["audio"],
    };
    assert.strictEqual(microphoneOrigin(address, request), request.securityOrigin);
    for (const changed of [
      { isMainFrame: false },
      { mediaTypes: ["audio", "video"] },
      { mediaTypes: [] },
      { mediaTypes: ["video"] },
      { securityOrigin: "https://other.example" },
      { requestingUrl: "https://notes.env.example.lazurio.io/" },
    ]) {
      assert.isUndefined(microphoneOrigin(address, { ...request, ...changed }));
    }
    for (const url of [
      "https://auth.lazurio.ai/",
      "https://dashboard.lazurio.ai/",
      "https://env.example.lazurio.io/",
      "https://t3code.env.example.lazurio.io/oauth2/callback",
      "https://t3code.env.example.lazurio.io:8080/",
      "https://t3code.env.example.lazurio.io.example.org/",
      "http://t3code.env.example.lazurio.io/",
    ]) {
      assert.isUndefined(
        microphoneOrigin(url, {
          ...request,
          requestingUrl: url,
          securityOrigin: new URL(url).origin,
        }),
      );
    }
  });
});
