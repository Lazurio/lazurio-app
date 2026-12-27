import { useState } from "react";

import type {
  NativeChatBridgeSnapshot,
  NativeChatBridgeThread,
  NativeChatBridgeView,
} from "../shared/nativeChatBridge.ts";

import type { Locale, NativeChatText } from "./messages.ts";
import {
  formatLoadOlderThreadsButton,
  formatThreadCount,
  formatThreadLabels,
  hasWipeFailure,
  stateDetailOf,
} from "./nativeChatFormat.ts";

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
  readonly onLoadOlderThreads?: (environmentId: string) => Promise<boolean>;
  readonly onSearchThreads?: (environmentId: string, query: string) => Promise<boolean>;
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

// Combines server-provided available threads with any already-subscribed thread IDs so the picker
// always shows human titles (never raw thread IDs).
const threadChoicesOf = (
  availableThreads: ReadonlyArray<NativeChatBridgeThread>,
  activeThreads: ReadonlyArray<string>,
): ReadonlyArray<NativeChatBridgeThread> => {
  const seen = new Set<string>();
  const list: Array<NativeChatBridgeThread> = [];
  for (const entry of availableThreads) {
    if (seen.has(entry.threadId)) continue;
    seen.add(entry.threadId);
    list.push(entry);
  }
  for (const threadId of activeThreads) {
    if (seen.has(threadId)) continue;
    seen.add(threadId);
    list.push({ threadId, title: "" });
  }
  return list;
};

export function NativeChatView(props: NativeChatViewProps) {
  const { text, locale, view, bridgeAvailable } = props;
  const { environments, connections } = view;
  const [messageInputs, setMessageInputs] = useState<Record<string, string>>({});
  const [searchInputs, setSearchInputs] = useState<Record<string, string>>({});
  const [searchHints, setSearchHints] = useState<Record<string, boolean>>({});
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
              const availableThreads =
                snapshot.state.phase === "connected" || snapshot.state.phase === "re-pairing"
                  ? snapshot.state.availableThreads
                  : [];
              const threadsLoadFailed =
                (snapshot.state.phase === "connected" || snapshot.state.phase === "re-pairing") &&
                snapshot.state.threadsLoadFailed === true;
              const threadsSnapshotTruncated =
                (snapshot.state.phase === "connected" || snapshot.state.phase === "re-pairing") &&
                snapshot.state.threadsSnapshotTruncated === true;
              const hasOlderThreads =
                (snapshot.state.phase === "connected" || snapshot.state.phase === "re-pairing") &&
                snapshot.state.hasOlderThreads === true;
              const olderThreadsCount =
                snapshot.state.phase === "connected" || snapshot.state.phase === "re-pairing"
                  ? snapshot.state.olderThreadsCount
                  : undefined;
              const olderThreadsLoadFailed =
                (snapshot.state.phase === "connected" || snapshot.state.phase === "re-pairing") &&
                snapshot.state.olderThreadsLoadFailed === true;
              const activeSearch =
                snapshot.state.phase === "connected" || snapshot.state.phase === "re-pairing"
                  ? snapshot.state.search
                  : undefined;
              const activeThreadSet = new Set(activeThreads);
              const threadChoices = threadChoicesOf(availableThreads, activeThreads);
              const allKnownThreads =
                activeSearch === undefined
                  ? threadChoices
                  : [...threadChoices, ...activeSearch.results];
              const threadLabels = formatThreadLabels(allKnownThreads, locale, text.untitledThread);
              const canMessage = snapshot.state.phase === "connected";
              const messageDraft = messageInputs[snapshot.environmentId] ?? "";
              const searchDraft = searchInputs[snapshot.environmentId] ?? activeSearch?.query ?? "";
              const searchTooShort = searchHints[snapshot.environmentId] === true;
              const explicitSelection = selectedThreads[snapshot.environmentId];
              const resolvedSelection =
                explicitSelection !== undefined && activeThreadSet.has(explicitSelection)
                  ? explicitSelection
                  : (activeThreads[0] ?? "");
              const selectedLabel =
                resolvedSelection === "" ? undefined : threadLabels.get(resolvedSelection);
              const isTerminalState =
                snapshot.state.phase === "refused" ||
                snapshot.state.phase === "needs-sign-in" ||
                snapshot.state.phase === "idle";
              const canReconnect =
                isTerminalState && knownEnvironmentIds.has(snapshot.environmentId);

              const chooseThread = (threadId: string) => {
                if (activeThreadSet.has(threadId)) {
                  setSelectedThreads((prev) => ({
                    ...prev,
                    [snapshot.environmentId]: threadId,
                  }));
                  return;
                }
                if (!canMessage || props.busy) return;
                void props.onSubscribeThread(snapshot.environmentId, threadId).then((ok) => {
                  if (!ok) return;
                  setSelectedThreads((prev) => ({
                    ...prev,
                    [snapshot.environmentId]: threadId,
                  }));
                });
              };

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

                  {(snapshot.state.phase === "connected" ||
                    snapshot.state.phase === "re-pairing") &&
                  (!threadsLoadFailed || threadChoices.length > 0) &&
                  (!threadsSnapshotTruncated || threadChoices.length > 0) ? (
                    <dl className="native-chat__facts">
                      <dt>{text.threadsLabel}</dt>
                      <dd className="native-chat__numeric">
                        {formatThreadCount(threadChoices.length, locale, text)}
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
                      {threadsLoadFailed ? (
                        <p
                          className="native-chat__banner native-chat__banner--problem"
                          role="alert"
                          data-testid={`native-chat-threads-load-failed-${snapshot.environmentId}`}
                        >
                          {text.threadsLoadFailed}
                        </p>
                      ) : null}
                      {threadsSnapshotTruncated ? (
                        <p
                          className="native-chat__banner"
                          role="status"
                          data-testid={`native-chat-snapshot-truncated-${snapshot.environmentId}`}
                        >
                          {text.threadsSnapshotTruncated}
                        </p>
                      ) : null}

                      <form
                        className="native-chat__inline-form"
                        onSubmit={(event) => {
                          event.preventDefault();
                          if (!canMessage || props.busy || props.onSearchThreads === undefined)
                            return;
                          const trimmed = searchDraft.trim();
                          if (trimmed === "") {
                            setSearchHints((prev) => ({
                              ...prev,
                              [snapshot.environmentId]: false,
                            }));
                            void props.onSearchThreads(snapshot.environmentId, "");
                            return;
                          }
                          if (trimmed.length < 2) {
                            setSearchHints((prev) => ({ ...prev, [snapshot.environmentId]: true }));
                            return;
                          }
                          setSearchHints((prev) => ({ ...prev, [snapshot.environmentId]: false }));
                          void props.onSearchThreads(snapshot.environmentId, trimmed);
                        }}
                      >
                        <label className="native-chat__field">
                          <span>{text.searchThreadsLabel}</span>
                          <input
                            type="search"
                            autoComplete="off"
                            enterKeyHint="search"
                            data-testid={`native-chat-search-input-${snapshot.environmentId}`}
                            placeholder={text.searchThreadsPlaceholder}
                            value={searchDraft}
                            onChange={(event) => {
                              const nextValue = event.target.value;
                              setSearchInputs((prev) => ({
                                ...prev,
                                [snapshot.environmentId]: nextValue,
                              }));
                              if (nextValue.trim().length >= 2 || nextValue.trim() === "") {
                                setSearchHints((prev) => ({
                                  ...prev,
                                  [snapshot.environmentId]: false,
                                }));
                              }
                            }}
                          />
                        </label>
                        <div className="native-chat__search-actions">
                          <button
                            type="submit"
                            className="native-chat__button native-chat__button--secondary"
                            data-testid={`native-chat-search-submit-${snapshot.environmentId}`}
                            disabled={!canMessage || props.busy || searchDraft.trim() === ""}
                          >
                            {text.searchThreadsButton}
                          </button>
                          {activeSearch === undefined ? null : (
                            <button
                              type="button"
                              className="native-chat__button native-chat__button--secondary"
                              data-testid={`native-chat-search-clear-${snapshot.environmentId}`}
                              disabled={!canMessage || props.busy}
                              onClick={() => {
                                setSearchInputs((prev) => ({
                                  ...prev,
                                  [snapshot.environmentId]: "",
                                }));
                                setSearchHints((prev) => ({
                                  ...prev,
                                  [snapshot.environmentId]: false,
                                }));
                                void props.onSearchThreads?.(snapshot.environmentId, "");
                              }}
                            >
                              {text.clearSearchButton}
                            </button>
                          )}
                        </div>
                      </form>

                      {searchTooShort ? (
                        <p className="native-chat__empty-inline" role="status">
                          {text.searchThreadsTooShort}
                        </p>
                      ) : null}

                      {activeSearch !== undefined ? (
                        activeSearch.failed === true ? (
                          <p
                            className="native-chat__banner native-chat__banner--problem"
                            role="alert"
                            data-testid={`native-chat-search-failed-${snapshot.environmentId}`}
                          >
                            {text.searchThreadsFailed}
                          </p>
                        ) : activeSearch.results.length === 0 ? (
                          <p
                            className="native-chat__empty-inline"
                            data-testid={`native-chat-search-empty-${snapshot.environmentId}`}
                          >
                            {text.searchThreadsEmpty}
                          </p>
                        ) : (
                          <ul
                            className="native-chat__thread-pills"
                            data-testid={`native-chat-search-results-${snapshot.environmentId}`}
                          >
                            {activeSearch.results.map((thread) => {
                              const isSelected = thread.threadId === resolvedSelection;
                              const label =
                                threadLabels.get(thread.threadId) ?? text.untitledThread;
                              return (
                                <li key={thread.threadId}>
                                  <button
                                    type="button"
                                    aria-pressed={isSelected}
                                    data-testid={`native-chat-search-thread-${snapshot.environmentId}-${thread.threadId}`}
                                    disabled={
                                      props.busy ||
                                      (!activeThreadSet.has(thread.threadId) && !canMessage)
                                    }
                                    className={
                                      isSelected
                                        ? "native-chat__pill native-chat__pill--active"
                                        : "native-chat__pill"
                                    }
                                    onClick={() => chooseThread(thread.threadId)}
                                  >
                                    {label}
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        )
                      ) : threadChoices.length === 0 ? (
                        threadsLoadFailed || threadsSnapshotTruncated ? null : (
                          <p className="native-chat__empty-inline">{text.threadsEmpty}</p>
                        )
                      ) : (
                        <ul
                          className="native-chat__thread-pills"
                          data-testid={`native-chat-thread-picker-${snapshot.environmentId}`}
                        >
                          {threadChoices.map((thread) => {
                            const isSelected = thread.threadId === resolvedSelection;
                            const label = threadLabels.get(thread.threadId) ?? text.untitledThread;
                            return (
                              <li key={thread.threadId}>
                                <button
                                  type="button"
                                  aria-pressed={isSelected}
                                  data-testid={`native-chat-thread-${snapshot.environmentId}-${thread.threadId}`}
                                  disabled={
                                    props.busy ||
                                    (!activeThreadSet.has(thread.threadId) && !canMessage)
                                  }
                                  className={
                                    isSelected
                                      ? "native-chat__pill native-chat__pill--active"
                                      : "native-chat__pill"
                                  }
                                  onClick={() => chooseThread(thread.threadId)}
                                >
                                  {label}
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}

                      {olderThreadsLoadFailed ? (
                        <p
                          className="native-chat__banner native-chat__banner--problem"
                          role="alert"
                          data-testid={`native-chat-older-load-failed-${snapshot.environmentId}`}
                        >
                          {text.olderThreadsLoadFailed}
                        </p>
                      ) : null}

                      {hasOlderThreads && activeSearch === undefined ? (
                        <div className="native-chat__older-row">
                          <button
                            type="button"
                            className="native-chat__button native-chat__button--secondary"
                            data-testid={`native-chat-load-older-${snapshot.environmentId}`}
                            disabled={!canMessage || props.busy}
                            onClick={() => void props.onLoadOlderThreads?.(snapshot.environmentId)}
                          >
                            {formatLoadOlderThreadsButton(olderThreadsCount, locale, text)}
                          </button>
                        </div>
                      ) : null}

                      {threadChoices.length === 0 &&
                      (activeSearch?.results.length ?? 0) === 0 ? null : (
                        <form
                          className="native-chat__inline-form"
                          onSubmit={(event) => {
                            event.preventDefault();
                            if (
                              !canMessage ||
                              resolvedSelection === "" ||
                              messageDraft.trim() === ""
                            )
                              return;
                            void props
                              .onSendMessage(
                                snapshot.environmentId,
                                resolvedSelection,
                                messageDraft,
                              )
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
                              {selectedLabel === undefined
                                ? text.messageLabelNoThread
                                : text.messageLabelSelected.replace("{thread}", selectedLabel)}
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
                              resolvedSelection === "" ||
                              messageDraft.trim() === ""
                            }
                          >
                            {text.sendButton}
                          </button>
                        </form>
                      )}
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
