// End-to-end tests only: each launch of the app keeps its data in a directory of its own
// (LAZURIO_APP_E2E_USER_DATA). Launches that run at once and share the development profile race
// for its files, among them the Local State whose key seals the tailnets' node keys on Windows.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The tests' own directories on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The paths of the tests' own directories.
import * as NodePath from "node:path";

// On Windows, Chromium's disk cache or a closing helper can hold a file handle briefly after
// app.close(), causing EPERM/EBUSY/ENOTEMPTY. Node's rmSync retries those errors with linear
// backoff (100 ms .. 1000 ms, capped at 10 retries / 5.5 s total) at zero cost when clean.
export const REMOVE_USER_DATA_OPTIONS = {
  recursive: true,
  force: true,
  maxRetries: 10,
  retryDelay: 100,
} as const satisfies NodeFS.RmOptions;

export const temporaryUserData = (): string =>
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lazurio-app-e2e-"));

export const removeUserData = (
  userData: string | undefined,
  rm: (path: string, options: NodeFS.RmOptions) => void = NodeFS.rmSync,
): void => {
  if (userData !== undefined) rm(userData, REMOVE_USER_DATA_OPTIONS);
};
