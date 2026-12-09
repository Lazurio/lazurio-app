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

// Whether the label names the update that did not install. A newer ready update takes the label,
// and the failed one is then said only in the bubble.
export const labelNamesFailed = (
  note: UpdateNote,
  waits: Pick<AppStatus, "updateWaits">["updateWaits"],
): boolean => waits !== null && note.version === waits.version;

// Whether an element of the strip can be read now: its page is visible and no style hides it, as a
// narrow strip hides the label's version beside an action.
export const readableNow = (
  page: { readonly visibilityState: string },
  element: { readonly checkVisibility: () => boolean },
): boolean => page.visibilityState === "visible" && element.checkVisibility();
