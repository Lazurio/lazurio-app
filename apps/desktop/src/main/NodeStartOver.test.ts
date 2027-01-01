import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { finish, mark } from "./NodeStartOver.ts";

// Two networks with a node each, as they lie in the app's folder.
const withNodes = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped();
  const filesOf = (tailnet: string) => ({
    keyFile: path.join(root, `${tailnet}.key`),
    stateDirectory: path.join(root, tailnet),
  });
  for (const tailnet of ["example-org", "other-org"]) {
    const files = filesOf(tailnet);
    yield* fileSystem.makeDirectory(files.stateDirectory);
    yield* fileSystem.writeFileString(path.join(files.stateDirectory, "state.sealed"), "sealed");
    yield* fileSystem.writeFileString(files.keyFile, "key");
  }
  const left = fileSystem
    .readDirectory(root)
    .pipe(Effect.map((names) => names.toSorted((a, b) => a.localeCompare(b))));
  return { root, filesOf, left };
});

describe("a network that starts over", () => {
  it.effect("keeps its node until the next start, which removes that node alone, once", () =>
    Effect.gen(function* () {
      const { root, filesOf, left } = yield* withNodes;
      yield* mark(root, "example-org");
      const before = yield* left;
      assert.includeMembers(before, ["example-org", "example-org.key"]);

      assert.isTrue(yield* finish(root, "other-org", filesOf("other-org")));
      assert.deepStrictEqual(yield* left, before);
      assert.isTrue(yield* finish(root, "example-org", filesOf("example-org")));
      assert.deepStrictEqual(yield* left, ["other-org", "other-org.key"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("does not start while something of the old node cannot go", () =>
    Effect.gen(function* () {
      const { root, filesOf, left } = yield* withNodes;
      yield* mark(root, "example-org");
      const fileSystem = yield* FileSystem.FileSystem;
      const refusing = {
        ...fileSystem,
        // As a file another program holds open on Windows.
        remove: () => fileSystem.readFile(`${root}/missing`).pipe(Effect.asVoid),
      };
      assert.isFalse(
        yield* finish(root, "example-org", filesOf("example-org")).pipe(
          Effect.provideService(FileSystem.FileSystem, refusing),
        ),
      );
      // The mark stays, so the next start tries again.
      assert.include(yield* left, "example-org.start-over");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
