import { useState, type FormEvent } from "react";

import type { NativeChatBridgeSnapshot, NativeChatTarget } from "../shared/nativeChatBridge.ts";

import type { Locale, NativeChatText } from "./messages.ts";
import { formatThreadCount, hasWipeFailure, stateDetailOf } from "./nativeChatFormat.ts";

export interface NativeChatViewProps {
  readonly snapshots: ReadonlyArray<NativeChatBridgeSnapshot>;
  readonly text: NativeChatText;
  readonly locale: Locale;
  readonly bridgeAvailable: boolean;
  readonly busy?: boolean;
  readonly actionError?: string | null;
  readonly fixtureState?: string;
  readonly onRefresh: () => void;
  readonly onConnect: (target: NativeChatTarget) => Promise<boolean>;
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
  const { text, locale, snapshots, bridgeAvailable } = props;
  const [environmentId, setEnvironmentId] = useState("");
  const [chatOrigin, setChatOrigin] = useState("");
  const [threadInputs, setThreadInputs] = useState<Record<string, string>>({});
  const [messageInputs, setMessageInputs] = useState<Record<string, string>>({});
  const [selectedThreads, setSelectedThreads] = useState<Record<string, string>>({});

  const submitConnect = (event: FormEvent) => {
    event.preventDefault();
    const env = environmentId.trim();
    const origin = chatOrigin.trim();
    if (env === "" || origin === "") return;
    void props.onConnect({ environmentId: env, chatOrigin: origin }).then((ok) => {
      if (!ok) return;
      setEnvironmentId("");
      setChatOrigin("");
    });
  };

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

  const stateMarker =
    props.fixtureState ??
    (snapshots.length === 0 ? "empty" : (snapshots[0]?.state.phase ?? "idle"));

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

      {props.actionError !== undefined && props.actionError !== null ? (
        <p className="native-chat__banner native-chat__banner--problem" role="alert">
          {text.actionErrorPrefix}: {props.actionError}
        </p>
      ) : null}

      <section className="native-chat__section" aria-label={text.connectHeading}>
        <h2 className="native-chat__section-title">{text.connectHeading}</h2>
        <form className="native-chat__form" onSubmit={submitConnect}>
          <label className="native-chat__field">
            <span>{text.environmentIdLabel}</span>
            <input
              type="text"
              inputMode="text"
              autoComplete="off"
              enterKeyHint="next"
              data-testid="native-chat-env-input"
              placeholder={text.environmentIdPlaceholder}
              value={environmentId}
              onChange={(event) => setEnvironmentId(event.target.value)}
            />
          </label>
          <label className="native-chat__field">
            <span>{text.chatOriginLabel}</span>
            <input
              type="url"
              inputMode="url"
              autoComplete="off"
              enterKeyHint="go"
              data-testid="native-chat-origin-input"
              placeholder={text.chatOriginPlaceholder}
              value={chatOrigin}
              onChange={(event) => setChatOrigin(event.target.value)}
            />
          </label>
          <div className="native-chat__actions">
            <button
              type="submit"
              className="native-chat__button"
              data-testid="native-chat-connect-submit"
              disabled={props.busy || environmentId.trim() === "" || chatOrigin.trim() === ""}
            >
              {props.busy ? text.connectingButton : text.connectButton}
            </button>
          </div>
        </form>
      </section>

      {snapshots.length === 0 ? (
        <section className="native-chat__card" data-testid="native-chat-empty">
          <h2>{text.emptyTitle}</h2>
          <p>{text.emptyLead}</p>
        </section>
      ) : (
        <ul className="native-chat__list" data-testid="native-chat-environments">
          {snapshots.map((snapshot) => {
            const detail = stateDetailOf(snapshot.state, locale, text);
            const wipeFailed = hasWipeFailure(snapshot.state);
            const activeThreads =
              snapshot.state.phase === "connected" || snapshot.state.phase === "re-pairing"
                ? snapshot.state.activeThreads
                : [];
            const canMessage = snapshot.state.phase === "connected";
            const threadDraft = threadInputs[snapshot.environmentId] ?? "";
            const messageDraft = messageInputs[snapshot.environmentId] ?? "";
            const activeThread = selectedThreads[snapshot.environmentId] ?? activeThreads[0] ?? "";
            const genNumber = new Intl.NumberFormat(locale).format(snapshot.credentialGeneration);

            return (
              <li
                key={snapshot.environmentId}
                className="native-chat__card"
                data-environment-id={snapshot.environmentId}
                data-phase={snapshot.state.phase}
              >
                <div className="native-chat__card-head">
                  <div className="native-chat__env-meta">
                    <h3 className="native-chat__env-id">{snapshot.environmentId}</h3>
                    <p className="native-chat__origin">{snapshot.chatOrigin}</p>
                  </div>
                  <span
                    className={`native-chat__badge native-chat__badge--${phaseTone(snapshot.state.phase)}`}
                    data-testid={`native-chat-phase-${snapshot.environmentId}`}
                  >
                    {text.phaseLabels[snapshot.state.phase]}
                  </span>
                </div>

                <dl className="native-chat__facts">
                  <dt>{text.generationLabel}</dt>
                  <dd className="native-chat__numeric">{genNumber}</dd>
                  {snapshot.state.phase === "connected" || snapshot.state.phase === "re-pairing" ? (
                    <>
                      <dt>{text.activeThreadsLabel}</dt>
                      <dd className="native-chat__numeric">
                        {formatThreadCount(activeThreads.length, locale, text)}
                      </dd>
                    </>
                  ) : null}
                </dl>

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
                  <button
                    type="button"
                    className="native-chat__button native-chat__button--secondary"
                    data-testid={`native-chat-disconnect-${snapshot.environmentId}`}
                    disabled={props.busy}
                    onClick={() => void props.onDisconnect(snapshot.environmentId)}
                  >
                    {snapshot.state.phase === "refused" ||
                    snapshot.state.phase === "needs-sign-in" ||
                    snapshot.state.phase === "idle"
                      ? text.removeButton
                      : text.disconnectButton}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </main>
  );
}
