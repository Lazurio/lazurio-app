import { useEffect, useState } from "react";

import type { AppStatus } from "../shared/bridge.ts";
import { networkBarStep, type NetworkBarStep } from "../shared/networkBar.ts";
import type { Text } from "./messages.ts";

// The app's status and the sign-in with the Lazurio account for the main window's network bar and
// the "network" page: the sign-in runs in the system's browser, and once Lazurio Auth answers the
// person's networks the app starts again with them (NetworkDirectory).
export const useNetworkSignIn = () => {
  const [status, setStatus] = useState<AppStatus | undefined>(undefined);
  const [localSigningIn, setLocalSigningIn] = useState(false);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    const stop = window.lazurio.onStatus(setStatus);
    void window.lazurio.status().then(setStatus);
    return stop;
  }, []);
  const signIn = () => {
    setLocalSigningIn(true);
    setFailed(false);
    setCopied(null);
    window.lazurio.signIn().then(
      () => setLocalSigningIn(false),
      () => {
        setLocalSigningIn(false);
        setFailed(true);
      },
    );
  };
  const signingIn = localSigningIn || status?.signingIn === true;
  const [wasSigningIn, setWasSigningIn] = useState(false);
  if (wasSigningIn !== signingIn) {
    setWasSigningIn(signingIn);
    if (signingIn) setCopied(null);
  }
  const step: NetworkBarStep | undefined =
    status === undefined ? undefined : networkBarStep(status);
  // While the sign-in waits, its address can be copied, for a browser other than the system's.
  const copySignIn = () => {
    window.lazurio.copySignIn().then(
      () => setCopied("copied"),
      () => setCopied("failed"),
    );
  };
  return { status, step, signingIn, failed, signIn, copied, copySignIn };
};

// The sign-in button's words: the sign-in with the Lazurio account, also for a session from before
// the app asked for the networks (nothing was signed in for them yet), or reading again.
export const signInLabel = (
  step: NetworkBarStep,
  failed: boolean,
  words: Text,
  length: "full" | "short" = "full",
): string =>
  failed || step === "not-read" || step === "empty"
    ? words.networkBarSteps.tryAgain
    : length === "short"
      ? words.networkBarSteps.signInShort
      : words.networksSignIn;
