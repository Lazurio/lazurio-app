import type { NativeChatBridgeState, NativeChatBridgeThread } from "../shared/nativeChatBridge.ts";

import type { Locale, NativeChatText } from "./messages.ts";

// Formats a thread count using the active locale's Intl.PluralRules (Czech: 1 vlákno, 2-4 vlákna,
// 0/5+ vláken; English: 1 thread, 0/2+ threads) and Intl.NumberFormat.
export const formatThreadCount = (count: number, locale: Locale, text: NativeChatText): string => {
  const safeCount = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  const formatted = new Intl.NumberFormat(locale).format(safeCount);
  const category = new Intl.PluralRules(locale).select(safeCount);
  const template =
    category === "one"
      ? text.threadCountOne
      : category === "few"
        ? text.threadCountFew
        : text.threadCountOther;
  return template.replace("{count}", formatted);
};

export const formatLoadOlderThreadsButton = (
  remainingCount: number | undefined,
  locale: Locale,
  text: NativeChatText,
): string => {
  if (remainingCount === undefined || !Number.isFinite(remainingCount) || remainingCount <= 0) {
    return text.loadOlderThreadsButton;
  }
  const formatted = new Intl.NumberFormat(locale).format(Math.floor(remainingCount));
  return text.loadOlderThreadsWithCount.replace("{count}", formatted);
};

// Produces distinct, human-readable labels for every thread without ever exposing raw threadIds:
// unique titles stay plain, colliding titles append localized last-activity time (`updatedAt`),
// and remaining collisions (identical minute or missing timestamp) append `(#1)`, `(#2)`, …
export const formatThreadLabels = (
  threads: ReadonlyArray<NativeChatBridgeThread>,
  locale: Locale,
  untitledLabel: string,
  timeZone?: string,
): ReadonlyMap<string, string> => {
  const baseById = new Map<string, string>();
  const baseCounts = new Map<string, number>();
  for (const entry of threads) {
    if (baseById.has(entry.threadId)) continue;
    const trimmed = entry.title.trim();
    const base = trimmed === "" ? untitledLabel : trimmed;
    baseById.set(entry.threadId, base);
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }

  const timeFormatter = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    ...(timeZone === undefined ? {} : { timeZone }),
  });

  const candidateById = new Map<string, string>();
  const candidateCounts = new Map<string, number>();
  for (const entry of threads) {
    if (candidateById.has(entry.threadId)) continue;
    const base = baseById.get(entry.threadId) ?? untitledLabel;
    let candidate = base;
    if ((baseCounts.get(base) ?? 0) > 1 && entry.updatedAt !== undefined) {
      const parsedMs = Date.parse(entry.updatedAt);
      if (Number.isFinite(parsedMs)) {
        // Keep date and time together on one line with non-breaking spaces.
        const formatted = timeFormatter.format(parsedMs).replace(/ /gu, "\u00a0");
        candidate = `${base} · ${formatted}`;
      }
    }
    candidateById.set(entry.threadId, candidate);
    candidateCounts.set(candidate, (candidateCounts.get(candidate) ?? 0) + 1);
  }

  const seenOrdinals = new Map<string, number>();
  const labels = new Map<string, string>();
  for (const entry of threads) {
    if (labels.has(entry.threadId)) continue;
    const candidate = candidateById.get(entry.threadId) ?? untitledLabel;
    if ((candidateCounts.get(candidate) ?? 0) > 1) {
      const ordinal = (seenOrdinals.get(candidate) ?? 0) + 1;
      seenOrdinals.set(candidate, ordinal);
      labels.set(entry.threadId, `${candidate} (#${ordinal})`);
    } else {
      labels.set(entry.threadId, candidate);
    }
  }
  return labels;
};

export const formatOutageHint = (
  attempt: number,
  retryInMs: number,
  locale: Locale,
  text: NativeChatText,
): string => {
  const formatter = new Intl.NumberFormat(locale);
  const safeAttempt = Math.max(1, Math.floor(Number.isFinite(attempt) ? attempt : 1));
  const seconds = Math.max(1, Math.ceil((Number.isFinite(retryInMs) ? retryInMs : 0) / 1000));
  return text.outageHint
    .replace("{attempt}", formatter.format(safeAttempt))
    .replace("{seconds}", formatter.format(seconds));
};

export const stateDetailOf = (
  state: NativeChatBridgeState,
  locale: Locale,
  text: NativeChatText,
): string | null => {
  switch (state.phase) {
    case "idle":
    case "connected":
      return null;
    case "pairing":
      return text.pairingHint;
    case "re-pairing":
      return text.rePairingHint;
    case "outage":
      return formatOutageHint(state.attempt, state.retryInMs, locale, text);
    case "needs-sign-in":
      return state.reason === "scope-not-granted"
        ? text.needsSignInScope
        : text.needsSignInSignedOut;
    case "refused":
      return state.wipeFailed === true
        ? text.refusedReasons[state.reason]
        : `${text.refusedReasons[state.reason]} ${text.credentialsClearedHint}`;
  }
};

export const hasWipeFailure = (state: NativeChatBridgeState): boolean =>
  (state.phase === "idle" || state.phase === "needs-sign-in" || state.phase === "refused") &&
  state.wipeFailed === true;

const BRIDGE_ERROR_CODE = /native chat bridge error:\s*([a-z-]+)/iu;

// Translates a closed NativeChatBridgeError code from IPC into a human-friendly sentence so raw
// technical error strings never appear in the UI.
export const formatBridgeActionError = (error: unknown, text: NativeChatText): string => {
  const message = error instanceof Error ? error.message : String(error);
  const code = BRIDGE_ERROR_CODE.exec(message)?.[1]?.toLowerCase();
  switch (code) {
    case "signed-out":
      return text.needsSignInSignedOut;
    case "scope-not-granted":
      return text.needsSignInScope;
    case "wipe-failed":
      return text.wipeFailedWarning;
    case "outage":
      return text.actionErrors.outage;
    case "refused":
      return text.actionErrors.refused;
    case "unknown-environment":
      return text.actionErrors.unknownEnvironment;
    case "not-connected":
      return text.actionErrors.notConnected;
    default:
      return text.actionErrors.unexpected;
  }
};
