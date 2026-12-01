import type { AppStatus, DeviceStatus } from "./bridge.ts";

// The bar at the top of the main window while an agent holds the computer: who works, Stop, and
// the Agent Desktop window. Without a working agent it says that the Organization's network is
// missing, when it is, on every page; otherwise it takes no height.
export const AGENT_BAR_HEIGHT = 36;

export const workingAgent = (
  status: DeviceStatus | null,
): { readonly environmentId: string; readonly label: string } | null =>
  status === null || status.agent === null || status.agent === "unknown" ? null : status.agent;

export const agentBarHeight = (status: DeviceStatus | null, networkMissing = false): number =>
  workingAgent(status) === null && !networkMissing ? 0 : AGENT_BAR_HEIGHT;

// The bar says that an update waits, once per version that could not install, at the start after
// it, until the person closes it; a Mac's notice may never show (notifications off).
export const updateBarShown = (status: Pick<AppStatus, "updateWaits">): boolean =>
  status.updateWaits !== null;

// What the update bar offers: the install once an update is ready, and until then the app's status,
// where the Updates section says whether it is still being checked, downloaded, or failed.
export const updateBarAction = (status: Pick<AppStatus, "updates">): "install" | "status" =>
  status.updates.state.phase === "ready" ? "install" : "status";
