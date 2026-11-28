import type { AppStatus } from "./bridge.ts";

// Why the latest read of the person's networks was not taken (NetworkDirectory.follow), for the bar,
// the help page and Copy status: Lazurio Auth out of reach; its 401, either 503 or another answer;
// a list that names a network twice or an address outside Lazurio's domains (`tailnets` names
// those networks); or a list this computer could not save. The last complete list stays.
export type NetworksProblemCode =
  | "unreachable"
  | "unauthorized"
  | "unavailable"
  | "inconsistent"
  | "unexpected"
  | "refused"
  | "not-saved";

export interface NetworksProblem {
  readonly code: NetworksProblemCode;
  readonly status?: number;
  readonly tailnets: ReadonlyArray<string>;
}

// What the main window says while the Organization's network is missing (AgentBar.tsx, and the
// "network" page in a page's place): sign in with the Lazurio account, which brings the person's
// networks (NetworkDirectory), sign in again, the read under way or failed, or an account whose
// list names no network; "help" where the account plays no part (IT's policy or a setting).
export type NetworkBarStep =
  | "sign-in"
  | "sign-in-again"
  | "reading"
  | "not-read"
  | "skipped"
  | "empty"
  | "help";

// The account and the latest read come first: an empty list saved earlier says "no network" only
// while the account is signed in and its latest read did not fail.
export const networkBarStep = (
  status: Pick<AppStatus, "tailnetSource" | "account" | "networksProblem" | "networksSkipped">,
): NetworkBarStep => {
  if (status.tailnetSource !== "built-in" && status.tailnetSource !== "lazurio-auth") {
    return "help";
  }
  switch (status.account) {
    case "signed-out":
      return "sign-in";
    case "needs-sign-in":
      return "sign-in-again";
    case "signed-in":
      if (status.networksProblem !== null) return "not-read";
      if (status.tailnetSource !== "lazurio-auth") return "reading";
      return status.networksSkipped.length > 0 ? "skipped" : "empty";
  }
};

// Whether the bar says something about the networks: the Organization's network is missing, or the
// account's latest read was not taken or left networks out, even while other networks are joined.
export const networkBarShown = (
  status: Pick<AppStatus, "networkMissing" | "account" | "networksProblem" | "networksSkipped">,
): boolean =>
  status.networkMissing ||
  (status.account === "signed-in" &&
    (status.networksProblem !== null || status.networksSkipped.length > 0));

// The bar's sentence: before the account's sign-in, "not set up" only when the app joins no network
// at all; with the built-in Lazurio Example joined, the sign-in brings the person's own networks.
export type NetworkBarSentence =
  | "not-set-up"
  | "own-networks"
  | "reading"
  | "not-read"
  | "skipped"
  | "empty"
  | "help";

export const networkBarSentence = (step: NetworkBarStep, joinsAny: boolean): NetworkBarSentence => {
  switch (step) {
    case "sign-in":
    case "sign-in-again":
      return joinsAny ? "own-networks" : "not-set-up";
    case "help":
      return "not-set-up";
    default:
      return step;
  }
};

// The steps where a sign-in is what the person does next: an empty list offers it to read again
// once the Admin added the person.
export const offersSignIn = (step: NetworkBarStep): boolean =>
  step === "sign-in" ||
  step === "sign-in-again" ||
  step === "not-read" ||
  step === "skipped" ||
  step === "empty";
