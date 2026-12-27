import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

// The networks' list and node states belong to an account. A signed-out app starts no network, so
// no node signs in through a browser's single sign-on. A session that ended by itself keeps both:
// without them every network would need a new Device's approval. The person's sign-out and another
// account's sign-in remove both (ADR 0003, point 5).

export interface NetworkPaths {
  // The person's saved network directory (network-directory.json).
  readonly directory: string;
  // The nodes' states and their sealed keys, one folder and one key per network.
  readonly stateRoot: string;
  // An empty file that says the list and the states are still to be removed: written before a
  // removal, so one that a quit cut off is finished at the next start.
  readonly mark: string;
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
  if (removed) yield* Effect.logInfo("auth: the networks' list and states are gone");
  else yield* Effect.logError("auth: the networks' list or states could not be removed");
  return removed;
});

// Marks the networks for removal; whether the mark is on disk.
export const mark = Effect.fn("SignedOutNetworks.mark")(function* (paths: NetworkPaths) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.writeFileString(paths.mark, "").pipe(
    Effect.as(true),
    Effect.catch(() =>
      Effect.logError("auth: the networks could not be marked for removal").pipe(Effect.as(false)),
    ),
  );
});

const unmark = Effect.fn("SignedOutNetworks.unmark")(function* (paths: NetworkPaths) {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem
    .remove(paths.mark, { force: true })
    .pipe(
      Effect.catch(() => Effect.logError("auth: the mark of the networks' removal could not go")),
    );
});

// Removes the networks for good; whether none of them can start again: they are gone, or marked,
// and the next start removes them before any starts. While their nodes run, the mark stays, since a
// node may still write into its folder until the app's restart stops it.
export const forget = Effect.fn("SignedOutNetworks.forget")(function* (
  paths: NetworkPaths,
  nodesRun: boolean,
) {
  const marked = yield* mark(paths);
  const cleared = yield* clear(paths);
  if (cleared && !nodesRun) yield* unmark(paths);
  return marked || cleared;
});

// At a start, before any network: finishes a marked removal. Whether the networks may start; a mark
// that cannot be checked counts as one.
export const finish = Effect.fn("SignedOutNetworks.finish")(function* (paths: NetworkPaths) {
  const fileSystem = yield* FileSystem.FileSystem;
  const marked = yield* fileSystem.exists(paths.mark).pipe(Effect.orElseSucceed(() => true));
  if (!marked) return true;
  if (!(yield* clear(paths))) return false;
  yield* unmark(paths);
  return true;
});
