import { useState } from "react";

import type { NativeChatBridgeSnapshot, NativeChatBridgeView } from "../shared/nativeChatBridge.ts";

import type { Locale, NativeChatText } from "./messages.ts";
import { formatThreadCount, hasWipeFailure, stateDetailOf } from "./nativeChatFormat.ts";

export interface NativeChatViewProps {
  readonly view: NativeChatBridgeView;
  readonly text: NativeChatText;
  readonly locale: Locale;
  readonly bridgeAvailable: boolean;
  readonly busy?: boolean;
  readonly actionError?: string | null;
  readonly fixtureState?: string;
  readonly onRefresh: () => void;
  readonly onConnect: (environmentId: string) => Promise<boolean>;
  readonly onSubscribeThread: (environmentId: string, threadId: string) => Promise<boolean>;
  readonly onSendMessage: (
    environmentId: string,
    threadId: string,
    payload: string,
  ) => Promise<boolean>;
  readonly onDisconnect: (environmentId: string) => Promise<boolean>;
}

const phaseTone = (phase: NativeChatBridgeSnapshot["state"]["phase"]): string => {
  switch (phase) {
    case "connected":
      return "ok";
    case "pairing":
    case "re-pairing":
    case "outage":
      return "attention";
    case "needs-sign-in":
    case "refused":
      return "problem";
    case "idle":
      return "muted";
  }
};

export function NativeChatView(props: NativeChatViewProps) {
  const { text, locale, view, bridgeAvailable } = props;
  const { environments, connections } = view;
  const [threadInputs, setThreadInputs] = useState<Record<string, string>>({});
  const [messageInputs, setMessageInputs] = useState<Record<string, string>>({});
  const [selectedThreads, setSelectedThreads] = useState<Record<string, string>>({});

  if (!bridgeAvailable) {
    return (
      <main
        className="native-chat"
        lang={locale}
        data-native-chat-state={props.fixtureState ?? "unavailable"}
      >
        <header className="native-chat__header">
          <div className="native-chat__heading">
            <h1>{text.title}</h1>
            <p className="native-chat__subtitle">{text.subtitle}</p>
          </div>
        </header>
        <section className="native-chat__card native-chat__card--problem" role="alert">
          <h2>{text.unavailableTitle}</h2>
          <p>{text.unavailableLead}</p>
        </section>
      </main>
    );
  }

  const knownEnvironmentIds = new Set(environments.map((env) => env.environmentId));
  const connectedIds = new Set(connections.map((snapshot) => snapshot.environmentId));
  const availableEnvironments = environments.filter((env) => !connectedIds.has(env.environmentId));
  const anyCardShowsWipeFailed = connections.some((snapshot) => hasWipeFailure(snapshot.state));
  const showTopPendingWipeWarning = view.pendingWipeWarning === true && !anyCardShowsWipeFailed;

  const stateMarker =
    props.fixtureState ??
    (connections.length > 0
      ? (connections[0]?.state.phase ?? "idle")
      : availableEnvironments.length > 0
        ? "available"
        : "empty");

  return (
    <main className="native-chat" lang={locale} data-native-chat-state={stateMarker}>
      <header className="native-chat__header">
        <div className="native-chat__heading">
          <h1>{text.title}</h1>
          <p className="native-chat__subtitle">{text.subtitle}</p>
        </div>
        <button
          type="button"
          className="native-chat__button native-chat__button--secondary"
          data-testid="native-chat-refresh"
          disabled={props.busy}
          onClick={props.onRefresh}
        >
          {text.refresh}
        </button>
      </header>

      {showTopPendingWipeWarning ? (
        <p
          className="native-chat__banner native-chat__banner--problem"
          role="alert"
          data-testid="native-chat-pending-wipe-warning"
        >
          {text.wipeFailedWarning}
        </p>
      ) : null}

      {props.actionError !== undefined && props.actionError !== null ? (
        <p
          className="native-chat__banner native-chat__banner--problem"
          role="alert"
          data-testid="native-chat-action-error"
        >
          {text.actionErrorPrefix}: {props.actionError}
        </p>
      ) : null}

      {availableEnvironments.length > 0 ? (
        <section className="native-chat__section" aria-label={text.availableHeading}>
          <h2 className="native-chat__section-title">{text.availableHeading}</h2>
          <ul className="native-chat__list" data-testid="native-chat-available">
            {availableEnvironments.map((environment) => (
              <li
                key={environment.environmentId}
                className="native-chat__row"
                data-environment-id={environment.environmentId}
              >
                <div className="native-chat__env-meta">
                  <span className="native-chat__env-name">{environment.name}</span>
                  {environment.organization === undefined ? null : (
                    <span className="native-chat__org">{environment.organization}</span>
                  )}
                </div>
                <button
                  type="button"
                  className="native-chat__button"
                  data-testid={`native-chat-connect-${environment.environmentId}`}
                  disabled={props.busy}
                  onClick={() => void props.onConnect(environment.environmentId)}
                >
                  {props.busy ? text.connectingButton : text.connectButton}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {connections.length === 0 && availableEnvironments.length === 0 ? (
        <section className="native-chat__card" data-testid="native-chat-empty">
          <h2>{text.noEnvironmentsTitle}</h2>
          <p>{text.noEnvironmentsLead}</p>
        </section>
      ) : null}

      {connections.length > 0 ? (
        <section className="native-chat__section" aria-label={text.connectedHeading}>
          {availableEnvironments.length > 0 ? (
            <h2 className="native-chat__section-title">{text.connectedHeading}</h2>
          ) : null}
          <ul className="native-chat__list" data-testid="native-chat-environments">
            {connections.map((snapshot) => {
              const detail = stateDetailOf(snapshot.state, locale, text);
              const wipeFailed = hasWipeFailure(snapshot.state);
              const activeThreads =
                snapshot.state.phase === "connected" || snapshot.state.phase === "re-pairing"
                  ? snapshot.state.activeThreads
                  : [];
              const canMessage = snapshot.state.phase === "connected";
              const threadDraft = threadInputs[snapshot.environmentId] ?? "";
              const messageDraft = messageInputs[snapshot.environmentId] ?? "";
              const activeThread =
                selectedThreads[snapshot.environmentId] ?? activeThreads[0] ?? "";
              const isTerminalState =
                snapshot.state.phase === "refused" ||
                snapshot.state.phase === "needs-sign-in" ||
                snapshot.state.phase === "idle";
              const canReconnect =
                isTerminalState && knownEnvironmentIds.has(snapshot.environmentId);

              return (
                <li
                  key={snapshot.environmentId}
                  className="native-chat__card"
                  data-environment-id={snapshot.environmentId}
                  data-phase={snapshot.state.phase}
                >
                  <div className="native-chat__card-head">
                    <div className="native-chat__env-meta">
                      <h3 className="native-chat__env-name">{snapshot.name}</h3>
                      {snapshot.organization === undefined ? null : (
                        <p className="native-chat__org">{snapshot.organization}</p>
                      )}
                    </div>
                    <span
                      className={`native-chat__badge native-chat__badge--${phaseTone(snapshot.state.phase)}`}
                      data-testid={`native-chat-phase-${snapshot.environmentId}`}
                    >
                      {text.phaseLabels[snapshot.state.phase]}
                    </span>
                  </div>

                  {snapshot.state.phase === "connected" || snapshot.state.phase === "re-pairing" ? (
                    <dl className="native-chat__facts">
                      <dt>{text.activeThreadsLabel}</dt>
                      <dd className="native-chat__numeric">
                        {formatThreadCount(activeThreads.length, locale, text)}
                      </dd>
                    </dl>
                  ) : null}

                  {detail === null ? null : (
                    <p className="native-chat__detail" role="status">
                      {detail}
                    </p>
                  )}

                  {wipeFailed ? (
                    <p
                      className="native-chat__banner native-chat__banner--problem"
                      role="alert"
                      data-testid={`native-chat-wipe-failed-${snapshot.environmentId}`}
                    >
                      {text.wipeFailedWarning}
                    </p>
                  ) : null}

                  {snapshot.state.phase === "connected" || snapshot.state.phase === "re-pairing" ? (
                    <div className="native-chat__threads">
                      {activeThreads.length === 0 ? (
                        <p className="native-chat__empty-inline">{text.activeThreadsEmpty}</p>
                      ) : (
                        <ul className="native-chat__thread-pills">
                          {activeThreads.map((threadId) => (
                            <li key={threadId}>
                              <button
                                type="button"
                                aria-pressed={threadId === activeThread}
                                className={
                                  threadId === activeThread
                                    ? "native-chat__pill native-chat__pill--active"
                                    : "native-chat__pill"
                                }
                                onClick={() =>
                                  setSelectedThreads((prev) => ({
                                    ...prev,
                                    [snapshot.environmentId]: threadId,
                                  }))
                                }
                              >
                                {threadId}
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}

                      <form
                        className="native-chat__inline-form"
                        onSubmit={(event) => {
                          event.preventDefault();
                          const nextThread = threadDraft.trim();
                          if (!canMessage || nextThread === "") return;
                          void props
                            .onSubscribeThread(snapshot.environmentId, nextThread)
                            .then((ok) => {
                              if (!ok) return;
                              setSelectedThreads((prev) => ({
                                ...prev,
                                [snapshot.environmentId]: nextThread,
                              }));
                              setThreadInputs((prev) => ({
                                ...prev,
                                [snapshot.environmentId]: "",
                              }));
                            });
                        }}
                      >
                        <label className="native-chat__field">
                          <span>{text.addThreadLabel}</span>
                          <input
                            type="text"
                            autoComplete="off"
                            enterKeyHint="done"
                            data-testid={`native-chat-thread-input-${snapshot.environmentId}`}
                            placeholder={text.threadIdPlaceholder}
                            value={threadDraft}
                            onChange={(event) =>
                              setThreadInputs((prev) => ({
                                ...prev,
                                [snapshot.environmentId]: event.target.value,
                              }))
                            }
                          />
                        </label>
                        <button
                          type="submit"
                          className="native-chat__button native-chat__button--secondary"
                          data-testid={`native-chat-subscribe-${snapshot.environmentId}`}
                          disabled={!canMessage || props.busy || threadDraft.trim() === ""}
                        >
                          {text.subscribeButton}
                        </button>
                      </form>

                      <form
                        className="native-chat__inline-form"
                        onSubmit={(event) => {
                          event.preventDefault();
                          if (!canMessage || activeThread === "" || messageDraft.trim() === "")
                            return;
                          void props
                            .onSendMessage(snapshot.environmentId, activeThread, messageDraft)
                            .then((ok) => {
                              if (!ok) return;
                              setMessageInputs((prev) => ({
                                ...prev,
                                [snapshot.environmentId]: "",
                              }));
                            });
                        }}
                      >
                        <label className="native-chat__field">
                          <span>
                            {activeThread === ""
                              ? text.messageLabelNoThread
                              : text.messageLabelSelected.replace("{thread}", activeThread)}
                          </span>
                          <input
                            type="text"
                            autoComplete="off"
                            enterKeyHint="send"
                            data-testid={`native-chat-message-input-${snapshot.environmentId}`}
                            placeholder={text.messagePlaceholder}
                            value={messageDraft}
                            onChange={(event) =>
                              setMessageInputs((prev) => ({
                                ...prev,
                                [snapshot.environmentId]: event.target.value,
                              }))
                            }
                          />
                        </label>
                        <button
                          type="submit"
                          className="native-chat__button"
                          data-testid={`native-chat-send-${snapshot.environmentId}`}
                          disabled={
                            !canMessage ||
                            props.busy ||
                            activeThread === "" ||
                            messageDraft.trim() === ""
                          }
                        >
                          {text.sendButton}
                        </button>
                      </form>
                    </div>
                  ) : null}

                  <div className="native-chat__actions">
                    {canReconnect ? (
                      <button
                        type="button"
                        className="native-chat__button"
                        data-testid={`native-chat-reconnect-${snapshot.environmentId}`}
                        disabled={props.busy}
                        onClick={() => void props.onConnect(snapshot.environmentId)}
                      >
                        {text.reconnectButton}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="native-chat__button native-chat__button--secondary"
                      data-testid={`native-chat-disconnect-${snapshot.environmentId}`}
                      disabled={props.busy}
                      onClick={() => void props.onDisconnect(snapshot.environmentId)}
                    >
                      {isTerminalState ? text.removeButton : text.disconnectButton}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </main>
  );
}
