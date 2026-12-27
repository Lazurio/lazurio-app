// What the log keeps of a Chromium process that ended (app "child-process-gone"): its type, the
// reason and the exit code, nothing that names a page or a person. A clean exit is no news.
export interface ChildProcessGoneEntry {
  readonly type: string;
  readonly reason: string;
  readonly exitCode: number;
}

export const logEntry = (details: {
  readonly type: string;
  readonly reason: string;
  readonly exitCode: number;
}): ChildProcessGoneEntry | undefined =>
  details.reason === "clean-exit"
    ? undefined
    : { type: details.type, reason: details.reason, exitCode: details.exitCode };
