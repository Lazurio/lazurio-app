import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

// The networks' list and node states belong to an account. A signed-out app starts no network, so
// no node signs in through a browser's single sign-on. A session that ended by itself keeps both:
// without them every network would need a new Device's approval. The person's sign-out and another
// account's sign-in remove both (ADR 0003, point 5).

export interface NetworkPaths {
  // The person's saved network directory (network-directory.json).
  readonly directory: string;
  // The nodes' states and their sealed keys, one folder and one key per network.
  readonly stateRoot: string;
  // A file that says the list and the states are still to be removed: written before a removal, so
  // one that a quit cut off is finished at the next start. SIGN_OUT in it: the person's sign-out.
  readonly mark: string;
  // The note of the account the networks belong to (AuthClient, last-account).
  readonly owner: string;
}

const SIGN_OUT = "sign-out";

// Removes the list and the nodes' states; whether nothing of them is left. A failure is logged and
// the start goes on without networks all the same.
export const clear = Effect.fn("SignedOutNetworks.clear")(function* (paths: NetworkPaths) {
  const fileSystem = yield* FileSystem.FileSystem;
  // A write of the list that a stop cut off leaves its staging file (NetworkDirectory).
  const all = [paths.stateRoot, paths.directory, `${paths.directory}.new`];
  const there = yield* Effect.forEach(all, (path) =>
    fileSystem.exists(path).pipe(Effect.orElseSucceed(() => true)),
  );
  // Each on its own: one that stays keeps no other. Only the removal says whether a path is gone.
  const gone = yield* Effect.forEach(all, (path) =>
    fileSystem.remove(path, { recursive: true, force: true }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ),
  );
  if (gone.includes(false)) {
    yield* Effect.logError("auth: the networks' list or states could not be removed");
    return false;
  }
  if (there.includes(true)) yield* Effect.logInfo("auth: the networks' list and states are gone");
  return true;
});

const writeMark = Effect.fn("SignedOutNetworks.writeMark")(function* (
  paths: NetworkPaths,
  text: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.writeFileString(paths.mark, text).pipe(
    Effect.as(true),
    Effect.catch(() =>
      Effect.logError("auth: the networks could not be marked for removal").pipe(Effect.as(false)),
    ),
  );
});

// Marks the networks for the person's sign-out, which ends the session too; whether it is on disk.
export const markSignOut = (paths: NetworkPaths) => writeMark(paths, SIGN_OUT);

// Whether a quit cut the person's sign-out off, maybe before the session ended.
export const signOutCutOff = Effect.fn("SignedOutNetworks.signOutCutOff")(function* (
  paths: NetworkPaths,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFileString(paths.mark).pipe(
    Effect.map((text) => text === SIGN_OUT),
    Effect.orElseSucceed(() => false),
  );
});

// Whether the mark is gone.
const unmark = Effect.fn("SignedOutNetworks.unmark")(function* (paths: NetworkPaths) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.remove(paths.mark, { force: true }).pipe(
    Effect.as(true),
    Effect.catch(() =>
      Effect.logError("auth: the mark of the networks' removal could not go").pipe(
        Effect.as(false),
      ),
    ),
  );
});

// Removes the networks for good; whether none of them can start again: they are gone, or marked,
// and the next start removes them before any starts. While their nodes run, the mark stays, since a
// node may still write into its folder until the app's restart stops it.
export const forget = Effect.fn("SignedOutNetworks.forget")(function* (
  paths: NetworkPaths,
  nodesRun: boolean,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const marked = yield* writeMark(paths, "");
  const cleared = yield* clear(paths);
  if (cleared && !nodesRun) yield* unmark(paths);
  if (marked || cleared) return true;
  // Without their owner they match no account: the next sign-in has to remove them first.
  yield* fileSystem.remove(paths.owner, { force: true }).pipe(Effect.ignore);
  return false;
});

// At a start, before any network: finishes a marked removal. Whether the networks may start: not
// while the mark cannot be checked, which removes nothing, nor while the networks or it stay.
export const finish = Effect.fn("SignedOutNetworks.finish")(function* (paths: NetworkPaths) {
  const fileSystem = yield* FileSystem.FileSystem;
  const marked = yield* fileSystem.exists(paths.mark).pipe(Effect.option);
  if (Option.isNone(marked)) {
    yield* Effect.logError("auth: the mark of the networks' removal could not be checked");
    return false;
  }
  if (!marked.value) return true;
  return (yield* clear(paths)) && (yield* unmark(paths));
});
