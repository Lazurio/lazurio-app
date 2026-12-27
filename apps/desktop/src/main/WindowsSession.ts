import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

// Lazurio App on Windows requires a signed-in interactive user session with a loaded profile for
// its window and DPAPI (docs/adr/0005). Detecting Session 0 early lets it log clear guidance and
// exit with status 1 instead of running invisibly or hanging after a self-restart.

export const NON_INTERACTIVE_MESSAGE =
  "Lazurio App on Windows requires a signed-in interactive user session with a loaded profile and cannot run in Session 0 (as a Windows service or a non-interactive scheduled task). Start Lazurio App inside a signed-in user session instead.";

export const PROBE_TIMEOUT = Duration.seconds(2);

type SessionCheckResult =
  | { readonly kind: "interactive"; readonly sessionId?: number }
  | { readonly kind: "non-interactive"; readonly sessionId: 0 }
  | {
      readonly kind: "unknown";
      readonly reason: "spawn-failed" | "timeout" | "nonzero-exit" | "unparsed";
    };

export interface SessionEnv {
  readonly sessionName: Option.Option<string>;
  readonly systemRoot: Option.Option<string>;
  readonly windir: Option.Option<string>;
}

export type SessionProbe<E, R> = (
  program: string,
  args: ReadonlyArray<string>,
) => Effect.Effect<{ readonly output: string; readonly exitCode: number }, E, R>;

// Normal desktop and RDP sessions set SESSIONNAME ("Console", "RDP-Tcp#0", ...). Services and
// S4U scheduled tasks leave it empty or set it to "Services".
export const isInteractiveSessionName = (sessionName: Option.Option<string>): boolean => {
  if (Option.isNone(sessionName)) return false;
  const name = sessionName.value.trim();
  return name !== "" && name.toLowerCase() !== "services";
};

// Fixed System32 path so PATH cannot choose another binary.
export const tasklistPath = (env: Pick<SessionEnv, "systemRoot" | "windir">): string => {
  const rawRoot = Option.match(env.systemRoot, {
    onSome: (value) => value.trim(),
    onNone: () => "",
  });
  const fallbackRoot = Option.match(env.windir, {
    onSome: (value) => value.trim(),
    onNone: () => "",
  });
  const root = (rawRoot || fallbackRoot || "C:\\Windows").replace(/[\\/]+$/u, "");
  return `${root}\\System32\\tasklist.exe`;
};

const parseCsvRow = (line: string): Array<string> => {
  const fields: Array<string> = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index];
    if (quoted) {
      if (ch === '"') {
        if (line[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      fields.push(field);
      field = "";
    } else {
      field += ch;
    }
  }
  fields.push(field);
  return fields;
};

// Parses `tasklist /FI "PID eq <pid>" /FO CSV /NH`. Column 1 (0-based) is the PID and column 3 is
// the numeric Session# ("0", "1", "2", ...), which does not depend on Windows display language.
export const parseTasklistSessionId = (output: string, pid: number): Option.Option<number> => {
  const expectedPid = String(pid);
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line.startsWith('"')) continue;
    const columns = parseCsvRow(line);
    if (columns.length < 4 || columns[1]?.trim() !== expectedPid) continue;
    const rawSession = columns[3]?.trim() ?? "";
    if (/^\d+$/u.test(rawSession)) return Option.some(Number(rawSession));
  }
  return Option.none();
};

export const checkWithPort = Effect.fn("WindowsSession.checkWithPort")(function* <E, R>(
  options: {
    readonly pid: number;
    readonly env: SessionEnv;
    readonly timeout?: Duration.Input;
  },
  run: SessionProbe<E, R>,
) {
  if (isInteractiveSessionName(options.env.sessionName)) {
    return { kind: "interactive" } as SessionCheckResult;
  }
  const program = tasklistPath(options.env);
  const args = ["/FI", `PID eq ${options.pid}`, "/FO", "CSV", "/NH"];
  const outcome = yield* run(program, args).pipe(
    Effect.map((result) => ({ ok: true as const, result })),
    Effect.orElseSucceed(() => ({ ok: false as const })),
    Effect.timeoutOption(options.timeout ?? PROBE_TIMEOUT),
  );
  if (Option.isNone(outcome)) return { kind: "unknown", reason: "timeout" } as SessionCheckResult;
  if (!outcome.value.ok) return { kind: "unknown", reason: "spawn-failed" } as SessionCheckResult;
  if (outcome.value.result.exitCode !== 0) {
    return { kind: "unknown", reason: "nonzero-exit" } as SessionCheckResult;
  }
  const sessionId = parseTasklistSessionId(outcome.value.result.output, options.pid);
  if (Option.isNone(sessionId)) {
    return { kind: "unknown", reason: "unparsed" } as SessionCheckResult;
  }
  return sessionId.value === 0
    ? ({ kind: "non-interactive", sessionId: 0 } as SessionCheckResult)
    : ({ kind: "interactive", sessionId: sessionId.value } as SessionCheckResult);
});

const spawnTasklist: SessionProbe<unknown, ChildProcessSpawner.ChildProcessSpawner> = Effect.fn(
  "WindowsSession.spawnTasklist",
)(function* (program: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make(program, args, { stderr: "ignore" }));
  const [output, exitCode] = yield* Effect.all(
    [
      child.stdout.pipe(
        Stream.decodeText(),
        Stream.runFold(
          () => "",
          (text, chunk) => text + chunk,
        ),
      ),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  );
  return { output, exitCode };
}, Effect.scoped);

const readEnv = Effect.fn("WindowsSession.readEnv")(function* () {
  const sessionName = yield* Config.option(Config.String("SESSIONNAME")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const systemRoot = yield* Config.option(Config.String("SystemRoot")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const windir = yield* Config.option(Config.String("WINDIR")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  return { sessionName, systemRoot, windir } satisfies SessionEnv;
});

export const check = Effect.fn("WindowsSession.check")(function* (pid: number) {
  const env = yield* readEnv();
  return yield* checkWithPort({ pid, env }, spawnTasklist);
});
