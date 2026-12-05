import type { AppStatus } from "../shared/bridge.ts";
import type { Text } from "./messages.ts";

// The update the strip's label speaks of, and its sentence for the bubble. A ready update comes
// first, since the label's Update installs it; one that did not install before, of another
// version, is said beside it. One that failed and is ready again says why it waits.
export interface UpdateNote {
  readonly version: string;
  readonly reason: "administrator" | "failed" | "ready";
  readonly sentence: string;
}

export const updateNoteOf = (
  status: Pick<AppStatus, "updateWaits" | "updates">,
  text: Text,
): UpdateNote => {
  const bubble = text.tabs.bubble;
  const waits = status.updateWaits;
  const state = status.updates.state;
  const ready = state.phase === "ready" ? state.version : undefined;
  const waitsSentence =
    waits === null
      ? undefined
      : (waits.reason === "administrator"
          ? bubble.updateAdministrator
          : bubble.updateFailed
        ).replace("{version}", waits.version);
  if (ready === undefined || (waits !== null && waits.version === ready)) {
    // A failed install, ready again or not ready at all: the label says the failed one.
    return {
      version: waits?.version ?? "",
      reason: waits?.reason ?? "ready",
      sentence: waitsSentence ?? "",
    };
  }
  const readySentence = (
    status.updates.installsAtStart === true ? bubble.updateReadyAtStart : bubble.updateReady
  ).replace("{version}", ready);
  return {
    version: ready,
    reason: "ready",
    sentence: waitsSentence === undefined ? readySentence : `${waitsSentence} ${readySentence}`,
  };
};
