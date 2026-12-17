import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { decide, openChoices, type Answer } from "./Microphone.ts";

const origin = "https://t3code.env.example.lazurio.io";
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = (yield* Path.Path).join(yield* fs.makeTempDirectoryScoped(), "choices");
  const user: { session?: string } = { session: "first" };
  const open = () =>
    openChoices(
      fs,
      file,
      {
        available: () => true,
        backend: () => undefined,
        seal: (text) => new TextEncoder().encode(text),
        open: (bytes) => new TextDecoder().decode(bytes),
      },
      () => user.session,
    );
  const choices = yield* open();
  const options = {
    origin,
    choices,
    valid: () => true,
    ask: (): Promise<Answer> => Promise.resolve({ allow: true, remember: true }),
    system: () => Promise.resolve(true),
  };
  return { user, choices, options, open, fs, file };
});
const run = <E>(test: (input: Effect.Success<typeof fixture>) => Effect.Effect<void, E>) =>
  fixture.pipe(Effect.flatMap(test), Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("uses a one-time grant once, with no file", () =>
  run(({ options, choices, fs, file }) =>
    Effect.gen(function* () {
      const ask = () => Promise.resolve({ allow: true, remember: false });
      assert.strictEqual(yield* decide({ ...options, ask }), "allowed");
      assert.isUndefined(choices.get(origin));
      assert.isFalse(yield* fs.exists(file));
    }),
  ),
);

it.effect(
  "remembers a choice across restart for only that origin and sign-in, and clears both choices",
  () =>
    run(({ options, choices, open, user }) =>
      Effect.gen(function* () {
        assert.strictEqual(yield* decide(options), "allowed");
        const other = "https://t3code.other.example.lazurio.io";
        assert.isUndefined(choices.get(other));
        yield* choices.set(other, false);
        const restarted = yield* open();
        const unexpected = () => Promise.reject(new Error("unexpected prompt"));
        assert.strictEqual(
          yield* decide({ ...options, choices: restarted, ask: unexpected }),
          "allowed",
        );
        assert.strictEqual(
          yield* decide({
            ...options,
            choices: restarted,
            origin: other,
            ask: unexpected,
            system: unexpected,
          }),
          "denied",
        );
        assert.strictEqual(
          yield* decide({ ...options, choices: restarted, system: () => Promise.resolve(false) }),
          "system",
        );
        yield* restarted.set(other, undefined);
        assert.isUndefined((yield* open()).get(other));
        delete user.session;
        assert.isUndefined(restarted.get(origin));
        user.session = "second";
        assert.isUndefined((yield* open()).get(origin));
      }),
    ),
);

it.effect("ignores a stale document, a sign-out during the OS prompt and an unsigned request", () =>
  run(({ options, choices, user }) =>
    Effect.gen(function* () {
      let valid = true;
      const ask = () => {
        valid = false;
        return options.ask();
      };
      assert.strictEqual(yield* decide({ ...options, ask, valid: () => valid }), "denied");
      assert.isUndefined(choices.get(origin));
      const system = () => {
        delete user.session;
        return Promise.resolve(true);
      };
      assert.strictEqual(yield* decide({ ...options, system }), "denied");
      assert.strictEqual(
        yield* decide({ ...options, ask: () => Promise.reject(new Error("unexpected")) }),
        "denied",
      );
      assert.isUndefined(choices.get(origin));
    }),
  ),
);

it.effect("fails closed on unreadable data and avoids persisting system refusal", () =>
  run(({ options, open, fs, file }) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(file, "broken");
      const choices = yield* open();
      assert.isUndefined(choices.get(origin));
      assert.strictEqual(
        yield* decide({ ...options, choices, system: () => Promise.resolve(false) }),
        "system",
      );
      assert.isUndefined(choices.get(origin));
    }),
  ),
);
