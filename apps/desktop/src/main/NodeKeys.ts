import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

// Each tailnet node's state key (ADR 0003): 32 random bytes with which the tailnet helper seals
// the node's state, its machine and node keys among it. The app keeps the key only sealed by the
// system's keystore, in one file per tailnet, and gives it to the helper when the node starts.

export const STATE_KEY_SIZE = 32;

// The system's keystore as Electron's safeStorage offers it: the Keychain on macOS, DPAPI on
// Windows, the Secret Service or KWallet on Linux.
export interface Keystore {
  readonly available: () => boolean;
  // Linux names the backend it uses; a backend without a keystore seals with a fixed password.
  readonly backend: () => string | undefined;
  readonly seal: (text: string) => Uint8Array;
  readonly open: (sealed: Uint8Array) => string;
}

// Linux backends that are no keystore: "basic_text" seals with a password built into Chromium.
export const NO_KEYSTORE: ReadonlySet<string> = new Set(["basic_text", "unknown"]);

export class NodeKeyError extends Schema.TaggedError<NodeKeyError>()("NodeKeyError", {
  // no-keystore: no keystore to seal with; key-inaccessible: the key's file cannot be checked or
  // read, which a person can repair; key-unreadable: the file was read and the keystore does not
  // open it; key-not-saved: a new key could not be sealed or written.
  reason: Schema.Literals(["no-keystore", "key-inaccessible", "key-unreadable", "key-not-saved"]),
  problem: Schema.String,
}) {
  override get message(): string {
    return `node key: ${this.problem}`;
  }
}

export interface StateKeyOptions {
  readonly keystore: Keystore;
  // Where the sealed key lives, next to the node's state directory.
  readonly path: string;
  // Development builds only: Linux without a keystore keeps working, with a warning.
  readonly allowWithoutKeystore: boolean;
}

const fromBase64 = (text: string): Uint8Array =>
  Uint8Array.from(atob(text), (character) => character.charCodeAt(0));
const toBase64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));

// A new key is first written whole to a file of its own beside the key's, ending with this.
const WRITING = ".writing";

// Writes the sealed key whole to a file of its own in the key's folder, syncs it, and links it
// into place, which fails rather than replace a file there (rename would replace it, also on
// Windows). A start cut off on the way leaves at most that file of its own, never a part key.
// A folder without hard links, such as a network share, gets the key written in place as before.
const writeWhole = Effect.fn("NodeKeys.writeWhole")(function* (path: string, sealed: Uint8Array) {
  const fileSystem = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const random = Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const writing = `${path}.${random}${WRITING}`;
  yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fileSystem.open(writing, { flag: "wx", mode: 0o600 });
      yield* file.writeAll(sealed);
      yield* file.sync;
    }),
  ).pipe(
    Effect.andThen(
      fileSystem.link(writing, path).pipe(
        Effect.catchIf(
          (error) => error.reason._tag !== "AlreadyExists",
          () =>
            Effect.logWarning(
              "tailnet node key: its folder takes no hard link, so the key is written in place",
            ).pipe(Effect.andThen(fileSystem.writeFile(path, sealed, { flag: "wx", mode: 0o600 }))),
        ),
      ),
    ),
    Effect.ensuring(fileSystem.remove(writing, { force: true }).pipe(Effect.ignore)),
  );
  // The link itself lasts once the folder is synced. Windows opens no folder, and NTFS keeps it.
  yield* Effect.scoped(
    fileSystem
      .open(paths.dirname(path), { flag: "r" })
      .pipe(Effect.flatMap((folder) => folder.sync)),
  ).pipe(Effect.ignore);
});

// Files of a new key left by a start that ended before it linked one into place: exactly the key's
// name, 16 hexadecimal digits and the ending, so another tailnet's key (`a.key` beside `a`) stays.
const removeLeftovers = Effect.fn("NodeKeys.removeLeftovers")(function* (path: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const key = paths.basename(path);
  const names = yield* fileSystem.readDirectory(paths.dirname(path));
  for (const name of names) {
    const middle = name.slice(key.length + 1, name.length - WRITING.length);
    if (name.startsWith(`${key}.`) && name.endsWith(WRITING) && /^[0-9a-f]{16}$/u.test(middle)) {
      yield* fileSystem.remove(paths.join(paths.dirname(path), name), { force: true });
    }
  }
});

// The node's state key: the one sealed at the path, or a new one, sealed and written there.
export const stateKey = Effect.fn("NodeKeys.stateKey")(function* (options: StateKeyOptions) {
  const failure = (reason: NodeKeyError["reason"], problem: string) =>
    new NodeKeyError({ reason, problem });
  if (!options.keystore.available()) {
    return yield* failure(
      "no-keystore",
      "the system's keystore is not available, so no tailnet node starts",
    );
  }
  const backend = options.keystore.backend();
  if (backend !== undefined && NO_KEYSTORE.has(backend)) {
    if (!options.allowWithoutKeystore) {
      return yield* failure(
        "no-keystore",
        `Linux offers no keystore here (${backend}), so no tailnet node starts`,
      );
    }
    yield* Effect.logWarning(
      `tailnet node keys: no keystore (${backend}); a development build seals them with Chromium's fixed password`,
    );
  }

  const fileSystem = yield* FileSystem.FileSystem;
  yield* removeLeftovers(options.path).pipe(Effect.ignore);
  const exists = yield* fileSystem
    .exists(options.path)
    .pipe(Effect.mapError(() => failure("key-inaccessible", "its key file cannot be checked")));
  // An empty file holds no key: an earlier version's write cut off before its first byte. Any
  // other file the keystore does not open stays, since it may hold a key it opens again later.
  const sealed = exists
    ? yield* fileSystem
        .readFile(options.path)
        .pipe(Effect.mapError(() => failure("key-inaccessible", "its key file cannot be read")))
    : undefined;
  if (sealed !== undefined && sealed.length === 0) {
    yield* Effect.logWarning("tailnet node key: its file is empty, so a new key replaces it");
    yield* fileSystem
      .remove(options.path)
      .pipe(
        Effect.mapError(() => failure("key-not-saved", "its empty key file cannot be removed")),
      );
  }
  if (sealed !== undefined && sealed.length > 0) {
    const key = yield* Effect.try({
      try: () => fromBase64(options.keystore.open(sealed)),
      catch: () => failure("key-unreadable", "the keystore does not open its sealed key"),
    });
    if (key.length !== STATE_KEY_SIZE) {
      return yield* failure("key-unreadable", "its sealed key has the wrong size");
    }
    return key;
  }

  const key = crypto.getRandomValues(new Uint8Array(STATE_KEY_SIZE));
  const sealedKey = yield* Effect.try({
    try: () => options.keystore.seal(toBase64(key)),
    catch: () => failure("key-not-saved", "the keystore does not seal a new key"),
  });
  yield* writeWhole(options.path, sealedKey).pipe(
    Effect.mapError(() => failure("key-not-saved", "its sealed key cannot be written")),
  );
  return key;
});
