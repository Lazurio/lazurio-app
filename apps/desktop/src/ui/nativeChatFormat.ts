import type { NativeChatBridgeState } from "../shared/nativeChatBridge.ts";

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
