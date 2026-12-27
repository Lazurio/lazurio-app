import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as PlatformError from "effect/PlatformError";

import { clear, finish, forget, mark, type NetworkPaths } from "./SignedOutNetworks.ts";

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
// A disk that removes nothing, or writes nothing.
const failing = <A, E, R>(
  body: Effect.Effect<A, E, R>,
  fails: { readonly remove?: boolean; readonly write?: boolean },
) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
    body.pipe(
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.FileSystem.of({
          ...fileSystem,
          ...(fails.remove === true ? { remove: refuse("remove") } : {}),
          ...(fails.write === true ? { writeFileString: refuse("writeFileString") } : {}),
        }),
      ),
    ),
  );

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
        assert.isTrue(yield* finish(paths));
        assert.deepStrictEqual(yield* left(paths), { networks: false, mark: false });
      }),
    ),
  );

  it.effect("finishes at the start a removal that was only marked", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        yield* leaveNetworks(paths);
        assert.isTrue(yield* mark(paths));
        assert.isTrue(yield* finish(paths));
        assert.deepStrictEqual(yield* left(paths), { networks: false, mark: false });
      }),
    ),
  );

  it.effect("keeps the networks at a start without a mark", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        yield* leaveNetworks(paths);
        assert.isTrue(yield* finish(paths));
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
        assert.isFalse(yield* failing(finish(paths), { remove: true }));
        assert.deepStrictEqual(yield* left(paths), { networks: true, mark: true });
        assert.isTrue(yield* finish(paths));
        assert.deepStrictEqual(yield* left(paths), { networks: false, mark: false });
      }),
    ),
  );

  it.effect("says so when the networks can be neither removed nor marked", () =>
    inTemp((paths) =>
      Effect.gen(function* () {
        yield* leaveNetworks(paths);
        assert.isFalse(yield* failing(forget(paths, false), { remove: true, write: true }));
      }),
    ),
  );
});
