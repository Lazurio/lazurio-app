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
  // A file that says the list and the states are still to be removed: written before a removal, so
  // one that a quit cut off is finished at the next start. Its text says which removal (readMark).
  readonly mark: string;
  // The note of the account the networks belong to (AuthClient, last-account).
  readonly owner: string;
  // The account's sealed session (AuthClient), which a sign-out has to end too.
  readonly session: string;
}

const SIGN_OUT = "sign-out";
const NETWORKS = "networks";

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

// What the mark says at a start; one that cannot be read is no missing one. An empty or partial
// one, whose write a quit cut off, counts as the sign-out's, so no session outlives it.
export type Removal = "none" | "networks" | "sign-out" | "unreadable";
export const readMark = Effect.fn("SignedOutNetworks.readMark")(function* (paths: NetworkPaths) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFileString(paths.mark).pipe(
    Effect.map((text): Removal => (text === NETWORKS ? "networks" : "sign-out")),
    Effect.catch((error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed<Removal>("none")
        : Effect.logError("auth: the mark of the networks' removal could not be read").pipe(
            Effect.as<Removal>("unreadable"),
          ),
    ),
  );
});

// Whether no sealed session is left: AuthClient removes its file, or empties one that stays.
const sessionGone = Effect.fn("SignedOutNetworks.sessionGone")(function* (paths: NetworkPaths) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFileString(paths.session).pipe(
    Effect.map((text) => text === ""),
    Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound")),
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
// and the next start removes them before any starts. While their nodes run, only the mark counts: a
// node may still write into its folder until the app's restart stops it. While a sealed session is
// left, the mark stays the sign-out's; another account's sign-in has removed it before.
export const forget = Effect.fn("SignedOutNetworks.forget")(function* (
  paths: NetworkPaths,
  nodesRun: boolean,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const ended = yield* sessionGone(paths);
  const marked = yield* writeMark(paths, ended ? NETWORKS : SIGN_OUT);
  const gone = (yield* clear(paths)) && !nodesRun;
  if (gone && ended) yield* unmark(paths);
  if (marked || gone) return true;
  // Without their owner they match no account: the next sign-in has to remove them first.
  yield* fileSystem.remove(paths.owner, { force: true }).pipe(Effect.ignore);
  return false;
});

// At a start, before any network: finishes what the mark says. Whether the networks may start: not
// after a mark that could not be read, which removes nothing, nor while the networks or the mark
// stay. The mark stays while a sign-out's sealed session does, so the next start ends it.
export const finish = Effect.fn("SignedOutNetworks.finish")(function* (
  paths: NetworkPaths,
  removal: Removal,
) {
  if (removal === "none") return true;
  if (removal === "unreadable") return false;
  const cleared = yield* clear(paths);
  if (removal === "sign-out" && !(yield* sessionGone(paths))) return false;
  return cleared && (yield* unmark(paths));
});
