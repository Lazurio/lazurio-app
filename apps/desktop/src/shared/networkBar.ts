import type { AppStatus } from "./bridge.ts";

// Why the latest read of the person's networks was not taken (NetworkDirectory.follow), for the label,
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

// What the main window says while the Organization's network is missing (StripLabel.tsx, and the
// "network" page in a page's place): sign in with the Lazurio account, which brings the person's
// networks (NetworkDirectory), sign in again, the read under way or failed, or an account whose
// list names no network; "help" where the account plays no part (IT's policy or a setting).
export type NetworkBarStep =
  | "sign-out-unfinished"
  | "other-account"
  | "window-sign-in"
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
  status: Pick<
    AppStatus,
    | "tailnetSource"
    | "account"
    | "networksProblem"
    | "networksSkipped"
    | "networksWaitForSignIn"
    | "otherAccount"
    | "signOutUnrevoked"
    | "windowSignInRefused"
  >,
): NetworkBarStep => {
  // A sign-out the Lazurio account did not end yet: the label says so, and its action is still the
  // sign-in (offersSignIn), which comes first for a signed-out app.
  if (status.account === "signed-out" && status.signOutUnrevoked !== undefined) {
    return "sign-out-unfinished";
  }
  // Networks wait for the account's sign-in whatever their source (SignedOutNetworks).
  if (status.networksWaitForSignIn === true) return "sign-in";
  // Another account than the last one on this computer signed in: the person checks it first,
  // whatever the networks' source.
  if (status.account === "signed-in" && status.otherAccount !== undefined) return "other-account";
  // Lazurio Auth refused to sign the window in from the app's sign-in (WindowSignIn): a new sign-in
  // of the account, whatever the networks' source.
  if (status.account === "signed-in" && status.windowSignInRefused === true) {
    return "window-sign-in";
  }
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

// Whether the strip's label says something about the networks: the Organization's network is missing, or the
// account's latest read was not taken or left networks out, even while other networks are joined; or
// Lazurio Auth refused the window's sign-in.
export const networkBarShown = (
  status: Pick<
    AppStatus,
    | "networkMissing"
    | "account"
    | "networksProblem"
    | "networksSkipped"
    | "networksWaitForSignIn"
    | "otherAccount"
    | "signOutUnrevoked"
    | "windowSignInRefused"
  >,
): boolean =>
  status.networkMissing ||
  (status.account === "signed-out" && status.signOutUnrevoked !== undefined) ||
  status.networksWaitForSignIn === true ||
  (status.account === "signed-in" &&
    (status.otherAccount !== undefined || status.windowSignInRefused === true)) ||
  (status.account === "signed-in" &&
    (status.networksProblem !== null || status.networksSkipped.length > 0));

// The steps where a sign-in is what the person does next: an empty list offers it to read again
// once the Admin added the person.
export const offersSignIn = (step: NetworkBarStep): boolean =>
  step === "sign-out-unfinished" ||
  step === "window-sign-in" ||
  step === "sign-in" ||
  step === "sign-in-again" ||
  step === "not-read" ||
  step === "skipped" ||
  step === "empty";
