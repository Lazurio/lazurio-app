import type { AppStatus, TailnetStatus } from "./bridge.ts";

// What the window's page waits for, from the state of the tailnet that serves it, so the waiting
// page says the step the person is at (Waiting.tsx): a key the system did not open, another key or
// state problem, a sign-in in the browser, the network connecting, or a network that runs while
// the Environment still does not answer (not approved yet, or the Environment is not running).
export type WaitingStep = "key-unopened" | "key" | "sign-in" | "connecting" | "unreachable";

const KEY_REASONS = new Set([
  "no-keystore",
  "key-inaccessible",
  "key-not-saved",
  "state-unreadable",
]);

// The step for the page's own tailnet; none without its status, or for a stop the person cannot act on.
export const waitingStep = (tailnet: TailnetStatus | undefined): WaitingStep | undefined => {
  switch (tailnet?.state) {
    case "stopped":
      if (tailnet.reason === "key-unreadable") return "key-unopened";
      return tailnet.reason !== undefined && KEY_REASONS.has(tailnet.reason) ? "key" : undefined;
    case "needs-login":
      return "sign-in";
    case "starting":
      return "connecting";
    case "running":
      return "unreachable";
    default:
      return undefined;
  }
};

// Whether the page in an Environment's place waits for its network with nothing for the person to
// press (variant B of the window's messages): the network's step is not known. The person can only
// leave for the Overview.
export const waitsWithoutAction = (
  waitsForTailnet: boolean,
  step: WaitingStep | undefined,
): boolean => waitsForTailnet && step === undefined;

// The page says that it cannot connect only after a load failed while the network ran. A network
// that has just started still counts as connecting, so a healthy start never flashes the failure.
export const stepAfterFailure = (
  step: WaitingStep | undefined,
  ran: boolean,
): WaitingStep | undefined => (step === "unreachable" && !ran ? "connecting" : step);

// Who approves this computer and helps with the Environment: an Organization's Admin, or Lazurio's
// support in a personal network, which has no Admin. Only the list of the person's own networks says
// which one it is; without it the page names both.
export type HelpFrom = "admin" | "support" | "either";

export const helpFrom = (
  status: Pick<AppStatus, "tailnetSource" | "networksPersonal">,
  served: string | undefined,
): HelpFrom => {
  if (served === undefined || status.tailnetSource !== "lazurio-auth") return "either";
  if (status.networksPersonal === undefined) return "either";
  return status.networksPersonal.includes(served) ? "support" : "admin";
};

// The step for the page served by `served`, from every tailnet's state: another Organization's
// network that waits for a sign-in or has a key problem never stands in for the page's own.
export const waitingStepFor = (
  tailnets: ReadonlyArray<TailnetStatus>,
  served: string | undefined,
): WaitingStep | undefined =>
  served === undefined
    ? undefined
    : waitingStep(tailnets.find((tailnet) => tailnet.tailnet === served));
