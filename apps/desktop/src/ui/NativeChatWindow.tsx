import { useCallback, useEffect, useState } from "react";

import type { NativeChatBridgeApi, NativeChatBridgeView } from "../shared/nativeChatBridge.ts";

import { localeOf, messages, type Locale } from "./messages.ts";
import { formatBridgeActionError } from "./nativeChatFormat.ts";
import { NativeChatView } from "./NativeChatView.tsx";

const POLL_INTERVAL_MS = 2000;

const EMPTY_VIEW: NativeChatBridgeView = {
  environments: [],
  connections: [],
};

export interface NativeChatWindowProps {
  readonly bridge?: NativeChatBridgeApi;
  readonly locale?: Locale;
}

export function NativeChatWindow(props: NativeChatWindowProps = {}) {
  const locale = props.locale ?? localeOf(navigator.language);
  const text = messages[locale].nativeChat;
  const bridge = props.bridge ?? window.lazurioChat;

  const [view, setView] = useState<NativeChatBridgeView>(EMPTY_VIEW);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const refresh = useCallback(
    async (options: { readonly silent?: boolean; readonly refreshThreads?: boolean } = {}) => {
      if (bridge === undefined) return;
      try {
        const next =
          options.refreshThreads === true
            ? await bridge.getState({ refresh: true })
            : await bridge.getState();
        setView(next);
      } catch {
        if (options.silent !== true) setActionError(text.actionErrors.outage);
      }
    },
    [bridge, text.actionErrors.outage],
  );

  useEffect(() => {
    if (bridge === undefined) return;
    let cancelled = false;
    const poll = () => {
      void bridge.getState().then(
        (next) => {
          if (!cancelled) setView(next);
        },
        () => {
          if (!cancelled) setActionError(text.actionErrors.outage);
        },
      );
    };
    poll();
    const timer = window.setInterval(poll, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [bridge, text.actionErrors.outage]);

  const runAction = async (
    work: () => Promise<void>,
    options: { readonly refreshAfter?: boolean } = {},
  ): Promise<boolean> => {
    if (bridge === undefined) return false;
    setBusy(true);
    setActionError(null);
    try {
      await work();
      if (options.refreshAfter !== false) {
        await refresh({ silent: true });
      }
      return true;
    } catch (error) {
      setActionError(formatBridgeActionError(error, text));
      await refresh({ silent: true });
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <NativeChatView
      view={view}
      text={text}
      locale={locale}
      bridgeAvailable={bridge !== undefined}
      busy={busy}
      actionError={actionError}
      onRefresh={() =>
        void runAction(
          async () => {
            if (bridge === undefined) return;
            const next = await bridge.getState({ refresh: true });
            setView(next);
          },
          { refreshAfter: false },
        )
      }
      onConnect={(environmentId) =>
        runAction(async () => {
          if (bridge === undefined) return;
          await bridge.connect({ environmentId });
        })
      }
      onLoadOlderThreads={(environmentId) =>
        runAction(
          async () => {
            if (bridge === undefined) return;
            const next = await bridge.getState({ loadOlderFor: environmentId });
            setView(next);
          },
          { refreshAfter: false },
        )
      }
      onSearchThreads={(environmentId, query) =>
        runAction(
          async () => {
            if (bridge === undefined) return;
            const next = await bridge.getState({ search: { environmentId, query } });
            setView(next);
          },
          { refreshAfter: false },
        )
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
