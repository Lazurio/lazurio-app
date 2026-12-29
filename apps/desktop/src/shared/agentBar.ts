import type { AppStatus, DeviceStatus } from "./bridge.ts";
import { networkBarShown } from "./networkBar.ts";
import { needsPerson } from "./registration.ts";

// The agent that holds the computer now; none while nobody knows (the helper was lost
// unconfirmed: its warning lives in the Agent Desktop window).
export const workingAgent = (
  status: DeviceStatus | null,
): { readonly environmentId: string; readonly label: string } | null =>
  status === null || status.agent === null || status.agent === "unknown" ? null : status.agent;

// What the label at the end of the tab strip says (TabStrip.tsx, variant B of the window's
// messages): one thing at a time, an agent at work before the account's networks before the networks
// this device is not in before an update.
export type StripLabelKind = "agent" | "network" | "connect" | "update" | "none";

export const stripLabelOf = (
  device: DeviceStatus | null,
  status:
    | Pick<
        AppStatus,
        | "networkMissing"
        | "tailnets"
        | "networksWaitForSignIn"
        | "account"
        | "networksProblem"
        | "networksSkipped"
        | "windowSignInRefused"
        | "updateWaits"
        | "updates"
      >
    | undefined,
): StripLabelKind => {
  if (workingAgent(device) !== null) return "agent";
  if (status === undefined) return "none";
  if (networkBarShown(status)) return "network";
  if (needsPerson(status.tailnets)) return "connect";
  return updateLabelShown(status) ? "update" : "none";
};

// The label speaks of an update that waits after a failed install, or of one that is ready, which
// installs at the next start or quit, or now with the label's Update.
export const updateLabelShown = (status: Pick<AppStatus, "updateWaits" | "updates">): boolean =>
  updateBarShown(status) || status.updates.state.phase === "ready";

// The label says that an update waits, once per version that could not install, at the start
// after it, until its "?" opened the app's status; a Mac's notice may never show.
export const updateBarShown = (status: Pick<AppStatus, "updateWaits">): boolean =>
  status.updateWaits !== null;

// What the update's label offers: the install once an update is ready; until then "?" opens the
// app's status, where Updates says whether it is still being checked, downloaded, or failed.
export const updateBarAction = (status: Pick<AppStatus, "updates">): "install" | "status" =>
  status.updates.state.phase === "ready" ? "install" : "status";
