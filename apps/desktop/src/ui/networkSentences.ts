import type { AppStatus } from "../shared/bridge.ts";
import type { NetworksProblem } from "../shared/networkBar.ts";
import type { Text } from "./messages.ts";

// The sentences about the latest read of the person's networks, for the bar, the "network" page,
// the status column and the main process's "What to do" dialog.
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

// "What to do" for the networks: for a read not taken its reason and what to do, for networks left
// out which ones and why, otherwise the Organization's network that is not set up.
export const networkHelpOf = (
  status: Pick<AppStatus, "account" | "networksProblem" | "networksSkipped">,
  text: Text,
): { readonly message: string; readonly detail: string } => {
  if (status.account === "signed-in" && status.networksProblem !== null) {
    return {
      message: notReadSentence(status.networksProblem, text),
      detail: text.networkNotReadHelp,
    };
  }
  if (status.account === "signed-in" && status.networksSkipped.length > 0) {
    return {
      message: skippedSentence(status.networksSkipped, text),
      detail: text.networkSkippedHelp,
    };
  }
  return { message: text.page.networkTitle, detail: text.networkMissing };
};
