import { useEffect, useState } from "react";

import type { AppStatus } from "../shared/bridge.ts";
import { networkBarStep, type NetworkBarStep, type NetworksProblem } from "../shared/networkBar.ts";
import type { Text } from "./messages.ts";

// The app's status and the sign-in with the Lazurio account for the main window's network bar and
// the "network" page: the sign-in runs in the system's browser, and once Lazurio Auth answers the
// person's networks the app starts again with them (NetworkDirectory).
export const useNetworkSignIn = () => {
  const [status, setStatus] = useState<AppStatus | undefined>(undefined);
  const [signingIn, setSigningIn] = useState(false);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    const stop = window.lazurio.onStatus(setStatus);
    void window.lazurio.status().then(setStatus);
    return stop;
  }, []);
  const signIn = () => {
    setSigningIn(true);
    setFailed(false);
    setCopied(null);
    window.lazurio.signIn().then(
      () => setSigningIn(false),
      () => {
        setSigningIn(false);
        setFailed(true);
      },
    );
  };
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

const namesOf = (names: ReadonlyArray<string>): string => names.join(", ");

// Why the latest read of the person's networks was not taken, as one short sentence.
export const notReadSentence = (problem: NetworksProblem, words: Text): string =>
  `${words.networkBarSteps.notRead} ${words.networkBarSteps.notReadBecause[problem.code].replace(
    "{names}",
    namesOf(problem.tailnets),
  )}`;

// The networks the latest read left out, as one short sentence.
export const skippedSentence = (skipped: ReadonlyArray<string>, words: Text): string =>
  (skipped.length === 1
    ? words.networkBarSteps.skippedOne
    : words.networkBarSteps.skippedMany
  ).replace("{names}", namesOf(skipped));

// The networks routed by their control server's suffix, as one short sentence.
export const byControlServerSentence = (names: ReadonlyArray<string>, words: Text): string =>
  words.networksByControlServer.replace("{names}", namesOf(names));
