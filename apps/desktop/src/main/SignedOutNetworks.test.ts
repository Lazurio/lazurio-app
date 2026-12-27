import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as PlatformError from "effect/PlatformError";

import {
  clear,
  finish,
  forget,
  markSignOut,
  type NetworkPaths,
  readMark,
} from "./SignedOutNetworks.ts";

const inTemp = <A, E>(
  body: (paths: NetworkPaths) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = yield* fileSystem.makeTempDirectoryScoped();
    return yield* body({
      directory: path.join(folder, "network-directory.json"),
      stateRoot: path.join(folder, "tailnets"),
      mark: path.join(folder, "networks-to-remove"),
      owner: path.join(folder, "last-account"),
      session: path.join(folder, "session.sealed"),
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

// A list, a network's key and its node's state.
const leaveNetworks = Effect.fn("leaveNetworks")(function* (paths: NetworkPaths) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.writeFileString(paths.directory, "{}");
  yield* fileSystem.makeDirectory(path.join(paths.stateRoot, "example"), { recursive: true });
  yield* fileSystem.writeFileString(path.join(paths.stateRoot, "example", "state.sealed"), "x");
  yield* fileSystem.writeFileString(path.join(paths.stateRoot, "example.key"), "k");
});
const left = Effect.fn("left")(function* (paths: NetworkPaths) {
  const fileSystem = yield* FileSystem.FileSystem;
  return {
    networks:
      (yield* fileSystem.exists(paths.directory)) || (yield* fileSystem.exists(paths.stateRoot)),
    mark: yield* fileSystem.exists(paths.mark),
  };
});
const refuse = (method: string) => (path: string) =>
  Effect.fail(
    PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method,
      pathOrDescriptor: path,
    }),
  );
// A disk that removes nothing or not this path, that writes or reads nothing, or cannot check a path.
const failing = <A, E, R>(
  body: Effect.Effect<A, E, R>,
  fails: {
    readonly remove?: boolean | string;
    readonly write?: boolean;
    readonly check?: string;
    readonly read?: boolean;
  },
) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
    body.pipe(
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.FileSystem.of({
          ...fileSystem,
          remove: (path, options) =>
            fails.remove === true || fails.remove === path
              ? refuse("remove")(path)
              : fileSystem.remove(path, options),
          exists: (path) =>
            fails.check === path ? refuse("access")(path) : fileSystem.exists(path),
          ...(fails.read === true ? { readFileString: refuse("readFileString") } : {}),
          ...(fails.write === true ? { writeFileString: refuse("writeFileString") } : {}),
        }),
      ),
    ),
  );

// A start.
const finishAt = (paths: NetworkPaths) =>
  Effect.flatMap(readMark(paths), (removal) => finish(paths, removal));

describe("SignedOutNetworks.clear", () => {
  it.effect("removes the person's network list and every network's state and key", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fileSystem.writeFileString(paths.directory, "{}");
        yield* fileSystem.makeDirectory(path.join(paths.stateRoot, "example"), { recursive: true });
        yield* fileSystem.writeFileString(path.join(paths.stateRoot, "example", "state"), "x");
        yield* fileSystem.writeFileString(path.join(paths.stateRoot, "example.key"), "k");
        assert.isTrue(yield* clear(paths));
        assert.isFalse(yield* fileSystem.exists(paths.directory));
        assert.isFalse(yield* fileSystem.exists(paths.stateRoot));
      }),
    ),
  );

  it.effect("has nothing to do when nothing is there", () =>
    inTemp((paths) => Effect.map(clear(paths), (cleared) => assert.isTrue(cleared))),
  );
});

describe("SignedOutNetworks.forget and finish", () => {
  it.effect("removes the networks at once, and leaves no mark while no node runs", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        yield* leaveNetworks(paths);
        assert.isTrue(yield* forget(paths, false));
        assert.deepStrictEqual(yield* left(paths), { networks: false, mark: false });
      }),
    ),
  );

  it.effect("keeps the mark while nodes run, so what they still write goes at the next start", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        yield* leaveNetworks(paths);
        assert.isTrue(yield* forget(paths, true));
        assert.deepStrictEqual(yield* left(paths), { networks: false, mark: true });
        yield* leaveNetworks(paths);
        assert.isTrue(yield* finishAt(paths));
        assert.deepStrictEqual(yield* left(paths), { networks: false, mark: false });
      }),
    ),
  );

  it.effect("finishes at the start a removal that was only marked", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        yield* leaveNetworks(paths);
        assert.isTrue(yield* markSignOut(paths));
        assert.isTrue(yield* finishAt(paths));
        assert.deepStrictEqual(yield* left(paths), { networks: false, mark: false });
      }),
    ),
  );

  it.effect("keeps the networks at a start without a mark", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        yield* leaveNetworks(paths);
        assert.isTrue(yield* finishAt(paths));
        assert.deepStrictEqual(yield* left(paths), { networks: true, mark: false });
      }),
    ),
  );

  it.effect("lets no network start while a marked removal cannot be finished", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        yield* leaveNetworks(paths);
        // Marked, though the disk removes nothing: the next start may still finish it.
        assert.isTrue(yield* failing(forget(paths, false), { remove: true }));
        assert.isFalse(yield* failing(finishAt(paths), { remove: true }));
        assert.deepStrictEqual(yield* left(paths), { networks: true, mark: true });
        assert.isTrue(yield* finishAt(paths));
        assert.deepStrictEqual(yield* left(paths), { networks: false, mark: false });
      }),
    ),
  );

  it.effect("leaves them no owner when they can be neither removed nor marked", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        yield* leaveNetworks(paths);
        yield* fileSystem.writeFileString(paths.owner, "somebody");
        assert.isFalse(
          yield* failing(forget(paths, false), { remove: paths.stateRoot, write: true }),
        );
        assert.isFalse(yield* fileSystem.exists(paths.owner));
      }),
    ),
  );

  it.effect("takes a folder it cannot check for one that is there", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        yield* leaveNetworks(paths);
        yield* fileSystem.remove(paths.directory);
        yield* markSignOut(paths);
        const broken = { check: paths.stateRoot, remove: paths.stateRoot };
        assert.isFalse(yield* failing(finishAt(paths), broken));
        assert.deepStrictEqual(yield* left(paths), { networks: true, mark: true });
      }),
    ),
  );

  it.effect("removes nothing and starts nothing while the mark cannot be read", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        yield* leaveNetworks(paths);
        yield* markSignOut(paths);
        assert.isFalse(yield* failing(finishAt(paths), { read: true }));
        assert.deepStrictEqual(yield* left(paths), { networks: true, mark: true });
      }),
    ),
  );

  it.effect("keeps the sign-out's mark while its session stays on the disk", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        yield* leaveNetworks(paths);
        yield* fileSystem.writeFileString(paths.session, "sealed");
        yield* markSignOut(paths);
        // The sign-out's own removal, whether or not nodes run, and then a start.
        for (const nodesRun of [true, false]) {
          assert.isTrue(yield* forget(paths, nodesRun));
          assert.strictEqual(yield* readMark(paths), "sign-out");
        }
        assert.isFalse(yield* finishAt(paths));
        assert.deepStrictEqual(yield* left(paths), { networks: false, mark: true });
        // AuthClient empties a file that it cannot remove.
        yield* fileSystem.writeFileString(paths.session, "");
        assert.isTrue(yield* finishAt(paths));
        assert.deepStrictEqual(yield* left(paths), { networks: false, mark: false });
      }),
    ),
  );

  it.effect("does not call running nodes' networks gone without a mark", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        yield* leaveNetworks(paths);
        yield* fileSystem.writeFileString(paths.owner, "somebody");
        assert.isFalse(yield* failing(forget(paths, true), { write: true }));
        // The node writes after the removal; no account matches what it leaves.
        yield* leaveNetworks(paths);
        assert.isFalse(yield* fileSystem.exists(paths.owner));
        // Once the app has started again, no node runs, and the next sign-in removes them.
        assert.isTrue(yield* finishAt(paths));
        assert.isTrue(yield* failing(forget(paths, false), { write: true }));
        assert.deepStrictEqual(yield* left(paths), { networks: false, mark: false });
      }),
    ),
  );

  it.effect("starts nothing while the mark cannot go, as each start would remove it again", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        yield* leaveNetworks(paths);
        yield* markSignOut(paths);
        assert.isFalse(yield* failing(finishAt(paths), { remove: paths.mark }));
        assert.deepStrictEqual(yield* left(paths), { networks: false, mark: true });
      }),
    ),
  );

  it.effect("tells a sign-out that was cut off from any other removal", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        assert.strictEqual(yield* readMark(paths), "none");
        // A quit during the mark's own write leaves it empty or partial: no session may outlive it.
        for (const text of ["", "sign", "netw"]) {
          yield* fileSystem.writeFileString(paths.mark, text);
          assert.strictEqual(yield* readMark(paths), "sign-out");
        }
        yield* markSignOut(paths);
        assert.strictEqual(yield* readMark(paths), "sign-out");
        yield* forget(paths, true);
        assert.strictEqual(yield* readMark(paths), "networks");
      }),
    ),
  );
});
