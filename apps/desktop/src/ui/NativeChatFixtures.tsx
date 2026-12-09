import { useState } from "react";

import type { NativeChatBridgeApi, NativeChatBridgeSnapshot } from "../shared/nativeChatBridge.ts";

import { localeOf, messages } from "./messages.ts";
import { NativeChatView } from "./NativeChatView.tsx";
import { NativeChatWindow } from "./NativeChatWindow.tsx";

// Sample states of the Native Chat window for end-to-end tests and visual QA, served only when
// LocalScheme has `fixtures: true` (unpackaged E2E runs).

const FIXTURE_SNAPSHOTS: Record<string, ReadonlyArray<NativeChatBridgeSnapshot>> = {
  empty: [],
  pairing: [
    {
      environmentId: "env-work-01",
      chatOrigin: "https://t3code.env-work-01.example.lazurio.io",
      credentialGeneration: 1,
      state: { phase: "pairing", generation: 1 },
    },
  ],
  connected: [
    {
      environmentId: "env-work-01",
      chatOrigin: "https://t3code.env-work-01.example.lazurio.io",
      credentialGeneration: 2,
      state: {
        phase: "connected",
        generation: 2,
        sessionId: "sess-02",
        activeThreads: ["thread-1", "thread-2"],
      },
    },
  ],
  "re-pairing": [
    {
      environmentId: "env-work-01",
      chatOrigin: "https://t3code.env-work-01.example.lazurio.io",
      credentialGeneration: 3,
      state: {
        phase: "re-pairing",
        generation: 3,
        activeThreads: ["thread-1"],
      },
    },
  ],
  outage: [
    {
      environmentId: "env-work-01",
      chatOrigin: "https://t3code.env-work-01.example.lazurio.io",
      credentialGeneration: 2,
      state: {
        phase: "outage",
        generation: 2,
        attempt: 3,
        retryInMs: 60_000,
        code: "outage",
      },
    },
  ],
  "needs-sign-in-scope": [
    {
      environmentId: "env-work-01",
      chatOrigin: "https://t3code.env-work-01.example.lazurio.io",
      credentialGeneration: 0,
      state: { phase: "needs-sign-in", reason: "scope-not-granted" },
    },
  ],
  "needs-sign-in-signed-out": [
    {
      environmentId: "env-work-01",
      chatOrigin: "https://t3code.env-work-01.example.lazurio.io",
      credentialGeneration: 0,
      state: { phase: "needs-sign-in", reason: "signed-out" },
    },
  ],
  refused: [
    {
      environmentId: "env-work-01",
      chatOrigin: "https://t3code.env-work-01.example.lazurio.io",
      credentialGeneration: 2,
      state: {
        phase: "refused",
        status: 403,
        reason: "lease-revoked",
        wipeFailed: true,
      },
    },
  ],
  // Worst-case real data: long Czech compound IDs, unbroken HTTPS origins, large counts, non-Latin
  // + diacritics thread labels, and simultaneous wipe failure.
  worst: [
    {
      environmentId: "nejneobhospodařovávatelnějšími-prostredi-0123456789abcdef",
      chatOrigin:
        "https://t3code.velmi-dlouhe-pracovni-prostredi.nejdelsi-organizace-na-svete.lazurio.io",
      credentialGeneration: 12_345,
      state: {
        phase: "connected",
        generation: 12_345,
        activeThreads: [
          "vlákno-čeština-ěščřžýáíéůú",
          "thread-日本語-🚀-000000000000000000000000000000",
          "t-3",
          "t-4",
          "t-5",
        ],
      },
    },
    {
      environmentId: "a",
      chatOrigin: "https://t3code.a.b.lazurio.io",
      credentialGeneration: 999_999,
      state: {
        phase: "outage",
        generation: 999_999,
        attempt: 1_234,
        retryInMs: 120_000,
        code: "outage",
      },
    },
    {
      environmentId: "revoked-env-with-disk-failure-0123456789",
      chatOrigin: "https://t3code.revoked.example-organization-name.lazurio.io",
      credentialGeneration: 4,
      state: {
        phase: "refused",
        status: 403,
        reason: "forbidden",
        wipeFailed: true,
      },
    },
  ],
};

const noopAsync = async () => true;

// Stateful in-memory bridge for E2E verification of NativeChatWindow rejection/removal behavior.
const createInteractiveRejectBridge = (): NativeChatBridgeApi => {
  let entries: Array<NativeChatBridgeSnapshot> = [
    {
      environmentId: "env-interactive-01",
      chatOrigin: "https://t3code.env-interactive-01.example.lazurio.io",
      credentialGeneration: 2,
      state: {
        phase: "connected",
        generation: 2,
        sessionId: "sess-interactive",
        activeThreads: ["thread-1"],
      },
    },
  ];
  let disconnectAttempts = 0;
  return {
    getState: async () => [...entries],
    connect: async () => {
      throw new Error("native chat bridge error: outage");
    },
    subscribeThread: async () => {
      throw new Error("native chat bridge error: outage-subscribe");
    },
    sendMessage: async () => {
      throw new Error("native chat bridge error: outage-send");
    },
    disconnect: async ({ environmentId }) => {
      disconnectAttempts += 1;
      if (disconnectAttempts === 1) {
        entries = entries.map((entry) =>
          entry.environmentId === environmentId
            ? { ...entry, state: { phase: "idle", wipeFailed: true } }
            : entry,
        );
        throw new Error("native chat bridge error: wipe-failed");
      }
      entries = entries.filter((entry) => entry.environmentId !== environmentId);
    },
  };
};

function InteractiveRejectFixture({ locale }: { readonly locale: "cs" | "en" }) {
  const [bridge] = useState(createInteractiveRejectBridge);
  return <NativeChatWindow bridge={bridge} locale={locale} />;
}

export function NativeChatFixtures() {
  const params = new URLSearchParams(location.search);
  const state = params.get("state") ?? "empty";
  const locale = localeOf(params.get("lang") ?? navigator.language);
  if (state === "interactive-reject") {
    return <InteractiveRejectFixture locale={locale} />;
  }
  const text = messages[locale].nativeChat;
  const snapshots = FIXTURE_SNAPSHOTS[state] ?? FIXTURE_SNAPSHOTS.empty ?? [];
  const bridgeAvailable = state !== "unavailable";

  return (
    <NativeChatView
      snapshots={snapshots}
      text={text}
      locale={locale}
      bridgeAvailable={bridgeAvailable}
      fixtureState={state}
      onRefresh={() => {}}
      onConnect={noopAsync}
      onSubscribeThread={noopAsync}
      onSendMessage={noopAsync}
      onDisconnect={noopAsync}
    />
  );
}
