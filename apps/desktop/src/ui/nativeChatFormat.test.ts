import { assert, describe, it } from "@effect/vitest";

import { messages } from "./messages.ts";
import {
  formatBridgeActionError,
  formatLoadOlderThreadsButton,
  formatOutageHint,
  formatThreadCount,
  formatThreadLabels,
  hasWipeFailure,
  stateDetailOf,
} from "./nativeChatFormat.ts";

describe("nativeChatFormat", () => {
  it("formats Czech and English thread counts with Intl.PluralRules", () => {
    assert.strictEqual(formatThreadCount(0, "cs", messages.cs.nativeChat), "0 vláken");
    assert.strictEqual(formatThreadCount(1, "cs", messages.cs.nativeChat), "1 vlákno");
    assert.strictEqual(formatThreadCount(2, "cs", messages.cs.nativeChat), "2 vlákna");
    assert.strictEqual(formatThreadCount(4, "cs", messages.cs.nativeChat), "4 vlákna");
    assert.strictEqual(formatThreadCount(5, "cs", messages.cs.nativeChat), "5 vláken");

    assert.strictEqual(formatThreadCount(0, "en", messages.en.nativeChat), "0 threads");
    assert.strictEqual(formatThreadCount(1, "en", messages.en.nativeChat), "1 thread");
    assert.strictEqual(formatThreadCount(2, "en", messages.en.nativeChat), "2 threads");
    assert.strictEqual(formatThreadCount(5, "en", messages.en.nativeChat), "5 threads");
  });

  it("formats outage retry hint with locale numbers and ceiling seconds", () => {
    const csHint = formatOutageHint(3, 60_000, "cs", messages.cs.nativeChat);
    assert.include(csHint, "3");
    assert.include(csHint, "60");

    const enHint = formatOutageHint(1, 15_000, "en", messages.en.nativeChat);
    assert.include(enHint, "1");
    assert.include(enHint, "15");
  });

  it("maps every NativeChatBridgeState detail and wipeFailed marker cleanly", () => {
    assert.isNull(stateDetailOf({ phase: "idle" }, "cs", messages.cs.nativeChat));
    assert.isNull(
      stateDetailOf(
        { phase: "connected", activeThreads: [], availableThreads: [] },
        "en",
        messages.en.nativeChat,
      ),
    );
    assert.strictEqual(
      stateDetailOf({ phase: "pairing" }, "cs", messages.cs.nativeChat),
      messages.cs.nativeChat.pairingHint,
    );
    assert.strictEqual(
      stateDetailOf(
        { phase: "re-pairing", activeThreads: ["t1"], availableThreads: [] },
        "en",
        messages.en.nativeChat,
      ),
      messages.en.nativeChat.rePairingHint,
    );
    assert.strictEqual(
      stateDetailOf(
        { phase: "needs-sign-in", reason: "scope-not-granted" },
        "cs",
        messages.cs.nativeChat,
      ),
      messages.cs.nativeChat.needsSignInScope,
    );
    assert.strictEqual(
      stateDetailOf({ phase: "needs-sign-in", reason: "signed-out" }, "en", messages.en.nativeChat),
      messages.en.nativeChat.needsSignInSignedOut,
    );
    assert.strictEqual(
      stateDetailOf(
        { phase: "refused", status: 403, reason: "lease-revoked", wipeFailed: true },
        "cs",
        messages.cs.nativeChat,
      ),
      messages.cs.nativeChat.refusedReasons["lease-revoked"],
    );
    assert.strictEqual(
      stateDetailOf(
        { phase: "refused", status: 403, reason: "lease-revoked" },
        "cs",
        messages.cs.nativeChat,
      ),
      `${messages.cs.nativeChat.refusedReasons["lease-revoked"]} ${messages.cs.nativeChat.credentialsClearedHint}`,
    );

    assert.isTrue(hasWipeFailure({ phase: "refused", reason: "forbidden", wipeFailed: true }));
    assert.isTrue(
      hasWipeFailure({ phase: "needs-sign-in", reason: "signed-out", wipeFailed: true }),
    );
    assert.isTrue(hasWipeFailure({ phase: "idle", wipeFailed: true }));
    assert.isFalse(hasWipeFailure({ phase: "refused", reason: "forbidden" }));
    assert.isFalse(hasWipeFailure({ phase: "connected", activeThreads: [], availableThreads: [] }));
  });

  it("translates closed IPC bridge error codes into localized human language", () => {
    assert.strictEqual(
      formatBridgeActionError(
        new Error("native chat bridge error: wipe-failed"),
        messages.cs.nativeChat,
      ),
      messages.cs.nativeChat.wipeFailedWarning,
    );
    assert.strictEqual(
      formatBridgeActionError(
        new Error("native chat bridge error: signed-out"),
        messages.en.nativeChat,
      ),
      messages.en.nativeChat.needsSignInSignedOut,
    );
    assert.strictEqual(
      formatBridgeActionError(
        new Error(
          "Error invoking remote method 'lazurio:chat-connect': native chat bridge error: unknown-environment",
        ),
        messages.cs.nativeChat,
      ),
      messages.cs.nativeChat.actionErrors.unknownEnvironment,
    );
    assert.strictEqual(
      formatBridgeActionError(new Error("something unexpected"), messages.en.nativeChat),
      messages.en.nativeChat.actionErrors.unexpected,
    );
  });

  it("disambiguates duplicate thread titles using localized timestamps and ordinals without exposing threadIds", () => {
    const csLabels = formatThreadLabels(
      [
        { threadId: "id-unique", title: "Jedinečné vlákno", updatedAt: "2026-12-09T10:00:00Z" },
        { threadId: "id-dup-1", title: "Plánování", updatedAt: "2026-12-09T10:30:00Z" },
        { threadId: "id-dup-2", title: "Plánování", updatedAt: "2026-12-08T14:15:00Z" },
        { threadId: "id-same-min-1", title: "Stejný čas", updatedAt: "2026-12-09T09:00:00Z" },
        { threadId: "id-same-min-2", title: "Stejný čas", updatedAt: "2026-12-09T09:00:00Z" },
        { threadId: "id-untitled-1", title: "" },
        { threadId: "id-untitled-2", title: "   " },
      ],
      "cs",
      messages.cs.nativeChat.untitledThread,
      "UTC",
    );
    assert.strictEqual(csLabels.get("id-unique"), "Jedinečné vlákno");
    assert.notStrictEqual(csLabels.get("id-dup-1"), csLabels.get("id-dup-2"));
    assert.include(csLabels.get("id-dup-1") ?? "", "Plánování · ");
    assert.include(csLabels.get("id-dup-2") ?? "", "Plánování · ");
    assert.include(csLabels.get("id-dup-1") ?? "", "\u00a0");
    assert.notInclude((csLabels.get("id-dup-1") ?? "").split(" · ")[1] ?? "", " ");
    assert.notInclude(csLabels.get("id-dup-1") ?? "", "(#");
    assert.notStrictEqual(csLabels.get("id-same-min-1"), csLabels.get("id-same-min-2"));
    assert.include(csLabels.get("id-same-min-1") ?? "", "(#1)");
    assert.include(csLabels.get("id-same-min-2") ?? "", "(#2)");
    assert.strictEqual(csLabels.get("id-untitled-1"), "Vlákno bez názvu (#1)");
    assert.strictEqual(csLabels.get("id-untitled-2"), "Vlákno bez názvu (#2)");
    for (const [id, label] of csLabels.entries()) {
      assert.notInclude(label, id);
    }

    assert.strictEqual(
      formatLoadOlderThreadsButton(42, "cs", messages.cs.nativeChat),
      "Načíst starší vlákna (zbývá 42)",
    );
    assert.strictEqual(
      formatLoadOlderThreadsButton(undefined, "en", messages.en.nativeChat),
      "Load older threads",
    );
    assert.strictEqual(
      formatLoadOlderThreadsButton(12, "en", messages.en.nativeChat),
      "Load older threads (12 remaining)",
    );
  });
});
