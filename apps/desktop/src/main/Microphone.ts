import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { Keystore } from "./NodeKeys.ts";

// A choice belongs to the current sign-in, which survives an app restart but never a sign-out.
// Keep the identifier sealed, just as in the account record. An unreadable record gives no rights.
const decisions = Schema.Struct({
  session: Schema.String,
  choices: Schema.Array(Schema.Tuple([Schema.String, Schema.Boolean])),
});
const encode = Schema.encodeEffect(Schema.fromJsonString(decisions));
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(decisions));

export const openChoices = Effect.fn("Microphone.openChoices")(function* (
  fs: FileSystem.FileSystem,
  file: string,
  keystore: Keystore,
  session: () => string | undefined,
) {
  const saved = yield* fs.readFile(file).pipe(
    Effect.flatMap((bytes) =>
      Effect.try({ try: () => keystore.open(bytes), catch: () => "unreadable" as const }),
    ),
    Effect.flatMap(decode),
    Effect.orElseSucceed(() => undefined),
  );
  let owner = session();
  const choices = new Map<string, boolean>(saved?.session === owner ? saved?.choices : []);
  const writes = yield* Semaphore.make(1);
  const current = () => {
    const next = session();
    if (next !== owner) {
      choices.clear();
      owner = next;
    }
    return next;
  };
  return {
    current,
    get: (origin: string) => (current() === undefined ? undefined : choices.get(origin)),
    set: (origin: string, allow: boolean | undefined) => {
      const id = current();
      if (id === undefined) return Effect.void;
      if (allow === undefined) choices.delete(origin);
      else choices.set(origin, allow);
      return writes.withPermits(1)(
        Effect.gen(function* () {
          if (id !== current()) return;
          const value = yield* encode({ session: id, choices: [...choices] });
          const bytes = yield* Effect.try({
            try: () => keystore.seal(value),
            catch: () => "unsealed" as const,
          });
          yield* fs.writeFile(file + ".new", bytes, { mode: 0o600 });
          yield* fs.rename(file + ".new", file);
        }).pipe(
          Effect.catch(() =>
            fs.remove(file, { force: true }).pipe(
              Effect.catch(() => Effect.logWarning("microphone: could not clear previous choices")),
              Effect.andThen(Effect.logWarning("microphone: changes could not be saved")),
            ),
          ),
        ),
      );
    },
  };
});
export type Choices = Effect.Success<ReturnType<typeof openChoices>>;

export type Answer = { readonly allow: boolean; readonly remember: boolean };
export const decide = Effect.fn("Microphone.decide")(function* (options: {
  readonly origin: string;
  readonly choices: Choices;
  readonly valid: () => boolean;
  readonly ask: () => Promise<Answer>;
  readonly system: () => Promise<boolean>;
}) {
  const { origin, choices, valid } = options;
  const session = choices.current();
  const current = () => session !== undefined && session === choices.current() && valid();
  if (!current()) return "denied" as const;
  const saved = choices.get(origin);
  const answer =
    saved === undefined
      ? yield* Effect.tryPromise({ try: options.ask, catch: () => "prompt-failed" as const })
      : { allow: saved, remember: false };
  if (!current()) return "denied" as const;
  if (answer.allow) {
    const granted = yield* Effect.tryPromise({
      try: options.system,
      catch: () => "system-failed" as const,
    });
    if (!current()) return "denied" as const;
    if (!granted) return "system" as const;
  }
  if (answer.remember) yield* choices.set(origin, answer.allow);
  return answer.allow && current() ? ("allowed" as const) : ("denied" as const);
});
