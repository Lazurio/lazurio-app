import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

// The networks belong to the signed-in account: its list from Lazurio Auth and every
// network's node state, which a node's sign-in registered for that person. A signed-out app keeps
// neither and starts no network, so no node signs in through a browser's single sign-on.

export interface NetworkPaths {
  // The person's saved network directory (network-directory.json).
  readonly directory: string;
  // The nodes' states and their sealed keys, one folder and one key per network.
  readonly stateRoot: string;
}

// Removes the list and the nodes' states; whether nothing of them is left. A failure is logged and
// the start goes on without networks all the same.
export const clear = Effect.fn("SignedOutNetworks.clear")(function* (paths: NetworkPaths) {
  const fileSystem = yield* FileSystem.FileSystem;
  const exists = (path: string) => fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false));
  const had =
    (yield* exists(paths.directory)) ||
    (yield* exists(`${paths.directory}.new`)) ||
    (yield* exists(paths.stateRoot));
  if (!had) return true;
  const removed = yield* Effect.all([
    fileSystem.remove(paths.directory, { force: true }),
    // A write of the list that a stop cut off leaves its staging file (NetworkDirectory).
    fileSystem.remove(`${paths.directory}.new`, { force: true }),
    fileSystem.remove(paths.stateRoot, { recursive: true, force: true }),
  ]).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (removed) yield* Effect.logInfo("auth: signed out, so the networks' list and states are gone");
  else yield* Effect.logError("auth: signed out, but the networks' list or states stayed");
  return removed;
});
