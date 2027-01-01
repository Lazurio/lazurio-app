import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

// Starting one network over with a new node (docs/adr/0011, point 5): when the app cannot tell whose
// account confirmed the device, the person may drop its node. The running node still writes into its
// folder, so a file beside it only marks the network and the next start removes the node's key and
// state before it starts. A sign-out removes the mark with everything else of the networks.

const markOf = (path: Path.Path, stateRoot: string, tailnet: string) =>
  path.join(stateRoot, `${tailnet}.start-over`);

export const mark = Effect.fn("NodeStartOver.mark")(function* (stateRoot: string, tailnet: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.writeFileString(markOf(path, stateRoot, tailnet), "");
});

// Removes the marked node; whether the network may start: not while anything of the old node stays.
export const finish = Effect.fn("NodeStartOver.finish")(function* (
  stateRoot: string,
  tailnet: string,
  files: { readonly keyFile: string; readonly stateDirectory: string },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const marked = markOf(path, stateRoot, tailnet);
  return yield* Effect.gen(function* () {
    if (!(yield* fileSystem.exists(marked))) return true;
    yield* fileSystem.remove(files.stateDirectory, { recursive: true, force: true });
    yield* fileSystem.remove(files.keyFile, { force: true });
    yield* fileSystem.remove(marked, { force: true });
    yield* Effect.logInfo("tailnet: the network starts over with a new node", { tailnet });
    return true;
  }).pipe(
    Effect.catch(() =>
      Effect.logError("tailnet: the node of a network that starts over could not be removed", {
        tailnet,
      }).pipe(Effect.as(false)),
    ),
  );
});
