import { assert, describe, it } from "@effect/vitest";

import type { UpdatesStatus } from "../shared/bridge.ts";
import { messages } from "./messages.ts";
import { updateLabel } from "./updateLabel.ts";

const text = messages.en.updates;
const status = (state: UpdatesStatus["state"], channel: UpdatesStatus["channel"] = "latest") => ({
  channel,
  state,
});

describe("updateLabel", () => {
  it("says why a build does not update itself, in the catalog's words", () => {
    for (const reason of ["unpackaged", "macos-unsigned", "linux-not-appimage"] as const) {
      const label = updateLabel(status({ phase: "off", reason }), "0.1.0", text);
      assert.strictEqual(label.text, text[reason]);
      assert.isFalse(label.canInstall);
    }
  });

  it("offers to install only a ready update, naming its version", () => {
    const ready = updateLabel(status({ phase: "ready", version: "0.2.0" }), "0.1.0", text);
    assert.isTrue(ready.canInstall);
    assert.include(ready.text, "0.2.0");
    for (const state of [
      { phase: "idle" },
      { phase: "checking" },
      { phase: "downloading", version: "0.2.0" },
      { phase: "installing", version: "0.2.0" },
      { phase: "restarting", version: "0.2.0" },
      { phase: "failed", problem: "electron-updater failed to check" },
    ] as const) {
      assert.isFalse(updateLabel(status(state), "0.1.0", text).canInstall);
    }
  });

  it("says a ready version a quit could not install waits for an administrator or a retry", () => {
    const state = { phase: "ready", version: "0.2.0" } as const;
    const needsAdministrator = updateLabel(
      { ...status(state), notInstalled: { version: "0.2.0", reason: "administrator" } },
      "0.1.0",
      text,
    );
    assert.strictEqual(
      needsAdministrator.text,
      text.readyNeedsAdministrator.replace("{version}", "0.2.0"),
    );
    assert.isTrue(needsAdministrator.canInstall);
    const failed = updateLabel(
      { ...status(state), notInstalled: { version: "0.2.0", reason: "failed" } },
      "0.1.0",
      text,
    );
    assert.strictEqual(failed.text, text.readyNotInstalled.replace("{version}", "0.2.0"));
    // A newer version than the one that did not install is an ordinary ready update.
    const newer = updateLabel(
      { ...status(state), notInstalled: { version: "0.1.5", reason: "administrator" } },
      "0.1.0",
      text,
    );
    assert.strictEqual(newer.text, text.ready.replace("{version}", "0.2.0"));
  });

  it("says on Windows that a ready version installs at the next start, not at a quit", () => {
    const state = { phase: "ready", version: "0.2.0" } as const;
    const ready = updateLabel({ ...status(state), installsAtStart: true }, "0.1.0", text);
    assert.strictEqual(ready.text, text.readyAtStart.replace("{version}", "0.2.0"));
    assert.isTrue(ready.canInstall);
    const failed = updateLabel(
      {
        ...status(state),
        installsAtStart: true,
        notInstalled: { version: "0.2.0", reason: "failed" },
      },
      "0.1.0",
      text,
    );
    assert.strictEqual(failed.text, text.readyNotInstalledAtStart.replace("{version}", "0.2.0"));
    for (const words of Object.values(messages)) {
      assert.notInclude(words.updates.readyAtStart, "when you quit");
      assert.notInclude(words.updates.readyAtStart, "až Lazurio App ukončíte");
    }
  });

  it("never shows the updater's own problem, only the catalog's text", () => {
    const label = updateLabel(status({ phase: "failed", problem: "ECONNRESET" }), "0.1.0", text);
    assert.strictEqual(label.text, text.failed);
  });

  it("says the chosen channel has no release yet, instead of a failure", () => {
    const label = updateLabel(status({ phase: "no-release" }), "0.1.0-nightly.20261117.8", text);
    assert.strictEqual(label.text, text.noRelease);
    assert.isFalse(label.canInstall);
    assert.notStrictEqual(label.text, text.failed);
  });

  it("explains the floor only to a nightly build on the stable channel", () => {
    const nightly = "0.2.0-nightly.20261116.5";
    assert.isTrue(updateLabel(status({ phase: "idle" }, "latest"), nightly, text).floor);
    assert.isFalse(updateLabel(status({ phase: "idle" }, "nightly"), nightly, text).floor);
    assert.isFalse(updateLabel(status({ phase: "idle" }, "latest"), "0.1.0", text).floor);
  });

  it("says that an install waits for Agent Desktop while the app cannot reach it", () => {
    for (const language of ["cs", "en"] as const) {
      const words = messages[language].updates;
      const installing = updateLabel(
        status({ phase: "installing", version: "0.2.0" }),
        "0.1.0",
        words,
        true,
      );
      assert.strictEqual(
        installing.text,
        words.installingWaitsForDevice.replace("{version}", "0.2.0"),
      );
      assert.notStrictEqual(installing.text, words.installing.replace("{version}", "0.2.0"));
      // A quit does not install it now, so the ready text must not promise that.
      const ready = updateLabel(status({ phase: "ready", version: "0.2.0" }), "0.1.0", words, true);
      assert.strictEqual(ready.text, words.readyWaitsForDevice.replace("{version}", "0.2.0"));
    }
    assert.strictEqual(
      updateLabel(status({ phase: "installing", version: "0.2.0" }), "0.1.0", text, false).text,
      text.installing.replace("{version}", "0.2.0"),
    );
  });
});
