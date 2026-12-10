import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  NON_INTERACTIVE_MESSAGE,
  PROBE_TIMEOUT,
  checkWithPort,
  isInteractiveSessionName,
  parseTasklistSessionId,
  tasklistPath,
  type SessionEnv,
  type SessionProbe,
} from "./WindowsSession.ts";

class SpawnError extends Schema.TaggedError<SpawnError>()("SpawnError", {}) {}

const emptyEnv: SessionEnv = {
  sessionName: Option.none(),
  systemRoot: Option.none(),
  windir: Option.none(),
};

describe("WindowsSession.isInteractiveSessionName", () => {
  it("recognizes interactive console and RDP session names", () => {
    assert.strictEqual(isInteractiveSessionName(Option.some("Console")), true);
    assert.strictEqual(isInteractiveSessionName(Option.some("RDP-Tcp#0")), true);
    assert.strictEqual(isInteractiveSessionName(Option.some(" Console ")), true);
  });

  it("treats empty, missing, and Services session names as needing a probe", () => {
    assert.strictEqual(isInteractiveSessionName(Option.none()), false);
    assert.strictEqual(isInteractiveSessionName(Option.some("")), false);
    assert.strictEqual(isInteractiveSessionName(Option.some("   ")), false);
    assert.strictEqual(isInteractiveSessionName(Option.some("Services")), false);
    assert.strictEqual(isInteractiveSessionName(Option.some("SERVICES")), false);
  });
});

describe("WindowsSession.tasklistPath", () => {
  it("resolves System32\\tasklist.exe from SystemRoot or WINDIR with a safe default", () => {
    assert.strictEqual(
      tasklistPath({ systemRoot: Option.some("D:\\Windows\\"), windir: Option.none() }),
      "D:\\Windows\\System32\\tasklist.exe",
    );
    assert.strictEqual(
      tasklistPath({ systemRoot: Option.none(), windir: Option.some("E:\\Win") }),
      "E:\\Win\\System32\\tasklist.exe",
    );
    assert.strictEqual(
      tasklistPath({ systemRoot: Option.none(), windir: Option.none() }),
      "C:\\Windows\\System32\\tasklist.exe",
    );
  });
});

describe("WindowsSession.parseTasklistSessionId", () => {
  it("reads numeric Session# for the matching PID across English and localized outputs", () => {
    assert.deepStrictEqual(
      parseTasklistSessionId('"Lazurio App.exe","1744","Services","0","45,120 K"\r\n', 1744),
      Option.some(0),
    );
    assert.deepStrictEqual(
      parseTasklistSessionId('"Lazurio App.exe","4102","Služby","0","45 120 kB"\r\n', 4102),
      Option.some(0),
    );
    assert.deepStrictEqual(
      parseTasklistSessionId('"Lazurio, ""App"".exe","9001","Console","2","80,000 K"\r\n', 9001),
      Option.some(2),
    );
  });

  it("returns none when the PID is absent or the output is an informational line", () => {
    assert.deepStrictEqual(
      parseTasklistSessionId(
        "INFO: No tasks are running which match the specified criteria.\r\n",
        1744,
      ),
      Option.none(),
    );
    assert.deepStrictEqual(
      parseTasklistSessionId('"Lazurio App.exe","9999","Services","0","45,120 K"\r\n', 1744),
      Option.none(),
    );
    assert.deepStrictEqual(
      parseTasklistSessionId('"Lazurio App.exe","1744","Services","bad","45,120 K"\r\n', 1744),
      Option.none(),
    );
  });
});

describe("WindowsSession.checkWithPort", () => {
  it.effect("returns interactive immediately without spawning when SESSIONNAME is Console", () =>
    Effect.gen(function* () {
      let called = false;
      const probe: SessionProbe<never, never> = () => {
        called = true;
        return Effect.succeed({ output: "", exitCode: 0 });
      };
      const result = yield* checkWithPort(
        { pid: 1234, env: { ...emptyEnv, sessionName: Option.some("Console") } },
        probe,
      );
      assert.deepStrictEqual(result, { kind: "interactive" });
      assert.strictEqual(called, false);
    }),
  );

  it.effect("detects Session 0 when SESSIONNAME is empty or Services", () =>
    Effect.gen(function* () {
      const seen: Array<{ program: string; args: ReadonlyArray<string> }> = [];
      const probe: SessionProbe<never, never> = (program, args) => {
        seen.push({ program, args });
        return Effect.succeed({
          output: '"Lazurio App.exe","2468","Services","0","32,000 K"\r\n',
          exitCode: 0,
        });
      };
      const result = yield* checkWithPort(
        {
          pid: 2468,
          env: {
            sessionName: Option.some(""),
            systemRoot: Option.some("C:\\Windows"),
            windir: Option.none(),
          },
        },
        probe,
      );
      assert.deepStrictEqual(result, { kind: "non-interactive", sessionId: 0 });
      assert.deepStrictEqual(seen, [
        {
          program: "C:\\Windows\\System32\\tasklist.exe",
          args: ["/FI", "PID eq 2468", "/FO", "CSV", "/NH"],
        },
      ]);
    }),
  );

  it.effect("allows startup when SESSIONNAME is cleared inside an interactive session", () =>
    Effect.gen(function* () {
      const probe: SessionProbe<never, never> = () =>
        Effect.succeed({
          output: '"Lazurio App.exe","5555","Console","2","50,000 K"\r\n',
          exitCode: 0,
        });
      const result = yield* checkWithPort({ pid: 5555, env: emptyEnv }, probe);
      assert.deepStrictEqual(result, { kind: "interactive", sessionId: 2 });
    }),
  );

  it.effect(
    "fails open when tasklist fails to spawn, exits non-zero, times out, or is unparsed",
    () =>
      Effect.gen(function* () {
        const spawnFail = yield* checkWithPort({ pid: 1, env: emptyEnv }, () =>
          Effect.fail(new SpawnError()),
        );
        assert.deepStrictEqual(spawnFail, { kind: "unknown", reason: "spawn-failed" });

        const nonZero = yield* checkWithPort({ pid: 1, env: emptyEnv }, () =>
          Effect.succeed({ output: "", exitCode: 1 }),
        );
        assert.deepStrictEqual(nonZero, { kind: "unknown", reason: "nonzero-exit" });

        const unparsed = yield* checkWithPort({ pid: 1, env: emptyEnv }, () =>
          Effect.succeed({ output: "unexpected output", exitCode: 0 }),
        );
        assert.deepStrictEqual(unparsed, { kind: "unknown", reason: "unparsed" });

        const fiber = yield* Effect.forkChild(
          checkWithPort({ pid: 1, env: emptyEnv }, () => Effect.never),
        );
        yield* TestClock.adjust(PROBE_TIMEOUT);
        const timedOut = yield* Fiber.join(fiber);
        assert.deepStrictEqual(timedOut, { kind: "unknown", reason: "timeout" });
      }),
  );

  it("explains what to do in its non-interactive log message", () => {
    assert.include(NON_INTERACTIVE_MESSAGE, "signed-in interactive user session");
    assert.include(NON_INTERACTIVE_MESSAGE, "Session 0");
    assert.include(NON_INTERACTIVE_MESSAGE, "Start Lazurio App inside a signed-in user session");
  });
});
