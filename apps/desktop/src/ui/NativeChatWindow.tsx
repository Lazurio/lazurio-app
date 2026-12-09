import { useCallback, useEffect, useState } from "react";

import type { NativeChatBridgeSnapshot, NativeChatTarget } from "../shared/nativeChatBridge.ts";

import { localeOf, messages } from "./messages.ts";
import { NativeChatView } from "./NativeChatView.tsx";

const POLL_INTERVAL_MS = 2000;

export function NativeChatWindow() {
  const locale = localeOf(navigator.language);
  const text = messages[locale].nativeChat;
  const bridge = window.lazurioChat;

  const [snapshots, setSnapshots] = useState<ReadonlyArray<NativeChatBridgeSnapshot>>([]);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (bridge === undefined) return;
    try {
      const next = await bridge.getState();
      setSnapshots(next);
    } catch {
      setActionError(text.phaseLabels.outage);
    }
  }, [bridge, text.phaseLabels.outage]);

  useEffect(() => {
    if (bridge === undefined) return;
    let cancelled = false;
    const poll = () => {
      void bridge.getState().then(
        (next) => {
          if (!cancelled) setSnapshots(next);
        },
        () => {
          if (!cancelled) setActionError(text.phaseLabels.outage);
        },
      );
    };
    poll();
    const timer = window.setInterval(poll, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [bridge, text.phaseLabels.outage]);

  const runAction = async (work: () => Promise<void>) => {
    setBusy(true);
    setActionError(null);
    try {
      await work();
      await refresh();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <NativeChatView
      snapshots={snapshots}
      text={text}
      locale={locale}
      bridgeAvailable={bridge !== undefined}
      busy={busy}
      actionError={actionError}
      onRefresh={() => void refresh()}
      onConnect={(target: NativeChatTarget) =>
        runAction(async () => {
          if (bridge === undefined) return;
          await bridge.connect(target);
        })
      }
      onSubscribeThread={(environmentId, threadId) =>
        runAction(async () => {
          if (bridge === undefined) return;
          await bridge.subscribeThread({ environmentId, threadId });
        })
      }
      onSendMessage={(environmentId, threadId, payload) =>
        runAction(async () => {
          if (bridge === undefined) return;
          await bridge.sendMessage({ environmentId, threadId, payload });
        })
      }
      onDisconnect={(environmentId) =>
        runAction(async () => {
          if (bridge === undefined) return;
          await bridge.disconnect({ environmentId });
        })
      }
    />
  );
}
