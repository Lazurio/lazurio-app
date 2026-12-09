import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

// The revocation's limit for tests is read only inside main.ts's testHooks, which a packaged app
// or a start without LAZURIO_APP_E2E leaves before it reads anything: the app keeps its 5 s.
const LIMIT = "LAZURIO_APP_E2E_REVOCATION_WITHIN_MS";

describe("main.ts's test hooks", () => {
  it.effect("read the revocation's limit for tests only behind their gate", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const source = yield* (yield* FileSystem.FileSystem).readFileString(
        path.join(import.meta.dirname, "main.ts"),
      );
      const start = source.indexOf("const testHooks = Effect.gen(function* () {");
      const end = source.indexOf("\n});\n", start);
      assert.isAbove(start, -1);
      const hooks = source.slice(start, end);
      const gate = hooks.indexOf("if (!enabled) {");
      // The gate: never in a packaged app, only with LAZURIO_APP_E2E, and it returns first.
      assert.match(hooks.slice(0, gate), /!Electron\.app\.isPackaged &&/u);
      assert.match(hooks.slice(0, gate), /Config\.Boolean\("LAZURIO_APP_E2E"\)/u);
      const limit = hooks.indexOf(LIMIT);
      assert.isAbove(limit, hooks.indexOf("return {", gate));
      // Nowhere else in main.ts.
      assert.strictEqual(source.split(LIMIT).length - 1, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
