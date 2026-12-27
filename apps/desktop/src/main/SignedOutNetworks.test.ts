import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { clear } from "./SignedOutNetworks.ts";

const inTemp = <A, E>(
  body: (paths: {
    readonly directory: string;
    readonly stateRoot: string;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = yield* fileSystem.makeTempDirectoryScoped();
    return yield* body({
      directory: path.join(folder, "network-directory.json"),
      stateRoot: path.join(folder, "tailnets"),
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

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
