import { useState } from "react";

import type {
  NativeChatBridgeApi,
  NativeChatBridgeSnapshot,
  NativeChatBridgeView,
  NativeChatEnvironmentChoice,
} from "../shared/nativeChatBridge.ts";

import { localeOf, messages, type Locale } from "./messages.ts";
import { NativeChatView } from "./NativeChatView.tsx";
import { NativeChatWindow } from "./NativeChatWindow.tsx";

// Sample states of the Native Chat window for end-to-end tests and visual QA, served only when
// LocalScheme has `fixtures: true` (unpackaged E2E runs).

const sampleEnvironments = (locale: Locale): ReadonlyArray<NativeChatEnvironmentChoice> =>
  locale === "cs"
    ? [
        {
          environmentId: "env-work-01.example",
          name: "Pracovní stanice",
          organization: "Ukázková Organizace",
        },
        {
          environmentId: "env-team-02.example",
          name: "Týmové Prostředí",
          organization: "Ukázková Organizace",
        },
      ]
    : [
        {
          environmentId: "env-work-01.example",
          name: "Workstation",
          organization: "Example Organization",
        },
        {
          environmentId: "env-team-02.example",
          name: "Team Environment",
          organization: "Example Organization",
        },
      ];

const fixtureViewsFor = (locale: Locale): Record<string, NativeChatBridgeView> => {
  const environments = sampleEnvironments(locale);
  const primary = environments[0] ?? {
    environmentId: "env-work-01.example",
    name: "Workstation",
    organization: "Example Organization",
  };
  return {
    empty: { environments: [], connections: [] },
    available: {
      environments,
      connections: [],
    },
    pairing: {
      environments,
      connections: [
        {
          environmentId: primary.environmentId,
          name: primary.name,
          ...(primary.organization === undefined ? {} : { organization: primary.organization }),
          state: { phase: "pairing" },
        },
      ],
    },
    connected: {
      environments,
      connections: [
        {
          environmentId: primary.environmentId,
          name: primary.name,
          ...(primary.organization === undefined ? {} : { organization: primary.organization }),
          state: {
            phase: "connected",
            activeThreads: ["thread-1", "thread-2"],
          },
        },
      ],
    },
    "re-pairing": {
      environments,
      connections: [
        {
          environmentId: primary.environmentId,
          name: primary.name,
          ...(primary.organization === undefined ? {} : { organization: primary.organization }),
          state: {
            phase: "re-pairing",
            activeThreads: ["thread-1"],
          },
        },
      ],
    },
    outage: {
      environments,
      connections: [
        {
          environmentId: primary.environmentId,
          name: primary.name,
          ...(primary.organization === undefined ? {} : { organization: primary.organization }),
          state: {
            phase: "outage",
            attempt: 3,
            retryInMs: 60_000,
            code: "outage",
          },
        },
      ],
    },
    "needs-sign-in-scope": {
      environments,
      connections: [
        {
          environmentId: primary.environmentId,
          name: primary.name,
          ...(primary.organization === undefined ? {} : { organization: primary.organization }),
          state: { phase: "needs-sign-in", reason: "scope-not-granted" },
        },
      ],
    },
    "needs-sign-in-signed-out": {
      environments,
      connections: [
        {
          environmentId: primary.environmentId,
          name: primary.name,
          ...(primary.organization === undefined ? {} : { organization: primary.organization }),
          state: { phase: "needs-sign-in", reason: "signed-out" },
        },
      ],
    },
    refused: {
      environments,
      connections: [
        {
          environmentId: primary.environmentId,
          name: primary.name,
          ...(primary.organization === undefined ? {} : { organization: primary.organization }),
          state: {
            phase: "refused",
            status: 403,
            reason: "lease-revoked",
            wipeFailed: true,
          },
        },
      ],
      pendingWipeWarning: true,
    },
    "pending-wipe": {
      environments,
      connections: [],
      pendingWipeWarning: true,
    },
    // Worst-case real data: long Czech compound names, long Organization names, large counts,
    // non-Latin + diacritics thread labels, and simultaneous wipe failure.
    worst: {
      environments: [
        {
          environmentId: "available-very-long.example",
          name: "Nejneobhospodařovávatelnější pracovní Prostředí pro mimořádně dlouhý název",
          organization: "Organizace s mimořádně dlouhým názvem bez zalomení 0123456789abcdef",
        },
        {
          environmentId: "env-long.example",
          name: "Pracovní stanice ěščřžýáíéůú",
          organization: "Ukázková Organizace",
        },
        {
          environmentId: "a.b",
          name: "A",
          organization: "B",
        },
        {
          environmentId: "revoked-env.example",
          name: "Odebrané Prostředí",
          organization: "Ukázková Organizace",
        },
      ],
      connections: [
        {
          environmentId: "env-long.example",
          name: "Nejneobhospodařovávatelnější pracovní Prostředí s diakritikou ěščřžýáíéůú",
          organization: "Nejdelší-Organizace-na-světě-bez-mezer-0123456789abcdef",
          state: {
            phase: "connected",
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
          environmentId: "a.b",
          name: "A",
          organization: "B",
          state: {
            phase: "outage",
            attempt: 1_234,
            retryInMs: 120_000,
            code: "outage",
          },
        },
        {
          environmentId: "revoked-env.example",
          name: "Odebrané Prostředí",
          organization: "Ukázková Organizace",
          state: {
            phase: "refused",
            status: 403,
            reason: "forbidden",
            wipeFailed: true,
          },
        },
      ],
      pendingWipeWarning: true,
    },
  };
};

const noopAsync = async () => true;

// Stateful in-memory bridge for E2E verification of NativeChatWindow rejection/removal behavior.
const createInteractiveRejectBridge = (): NativeChatBridgeApi => {
  const environments: ReadonlyArray<NativeChatEnvironmentChoice> = [
    {
      environmentId: "env-interactive-01.example",
      name: "Interactive Environment",
      organization: "Example Organization",
    },
  ];
  let entries: Array<NativeChatBridgeSnapshot> = [
    {
      environmentId: "env-interactive-01.example",
      name: "Interactive Environment",
      organization: "Example Organization",
      state: {
        phase: "connected",
        activeThreads: ["thread-1"],
      },
    },
  ];
  let pendingWipe = false;
  let disconnectAttempts = 0;
  return {
    getState: async () => ({
      environments,
      connections: [...entries],
      ...(pendingWipe ? { pendingWipeWarning: true } : {}),
    }),
    connect: async () => {
      throw new Error("native chat bridge error: outage");
    },
    subscribeThread: async () => {
      throw new Error("native chat bridge error: outage");
    },
    sendMessage: async () => {
      throw new Error("native chat bridge error: outage");
    },
    disconnect: async ({ environmentId }) => {
      disconnectAttempts += 1;
      if (disconnectAttempts === 1) {
        pendingWipe = true;
        entries = entries.map((entry) =>
          entry.environmentId === environmentId
            ? { ...entry, state: { phase: "idle", wipeFailed: true } }
            : entry,
        );
        throw new Error("native chat bridge error: wipe-failed");
      }
      pendingWipe = false;
      entries = entries.filter((entry) => entry.environmentId !== environmentId);
    },
  };
};

function InteractiveRejectFixture({ locale }: { readonly locale: Locale }) {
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
  const fixtureViews = fixtureViewsFor(locale);
  const view = fixtureViews[state] ?? fixtureViews.empty ?? { environments: [], connections: [] };
  const bridgeAvailable = state !== "unavailable";

  return (
    <NativeChatView
      view={view}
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
