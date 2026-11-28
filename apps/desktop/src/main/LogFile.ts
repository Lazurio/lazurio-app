// @effect-diagnostics-next-line nodeBuiltinImport:off - Written synchronously from stdout's write, where no Effect runs.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The same synchronous writer's paths.
import * as NodePath from "node:path";

// The main process's log also in `logs/main.log` in the app's data folder, since a start from the
// Dock, Finder or the Start menu loses stdout and stderr. It turns over at MAX_BYTES, keeps KEPT
// older files, and every line passes redact, so no token or sign-in return reaches the file.

export const LOG_FOLDER = "logs";
export const LOG_FILE = "main.log";
const MAX_BYTES = 1_000_000;
const KEPT = 3;

// What looks like a secret or a sign-in's return: a bearer token, a JWT, the code, state, token or
// hand-over of a query or JSON field, and a value of 40 or more base64url characters.
const SECRETS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer <redacted>"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/gu, "<redacted-jwt>"],
  [
    /\b(code|state|session_state|token|access_token|refresh_token|id_token|handOver|hand_over|password|secret)(["']?\s*[=:]\s*["']?)[^\s&"',}]+/giu,
    "$1$2<redacted>",
  ],
  [/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_-])/gu, "<redacted>"],
];

export const redact = (line: string): string =>
  SECRETS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), line);

export interface RotatingLog {
  readonly file: string;
  readonly write: (text: string) => void;
}

// Appends to `<folder>/main.log`, turning it over to main.1.log … main.<kept>.log once it would
// pass `maxBytes`. A file that cannot be written changes nothing for the app.
export const rotatingLog = (folder: string, maxBytes = MAX_BYTES, kept = KEPT): RotatingLog => {
  const file = NodePath.join(folder, LOG_FILE);
  const older = (index: number) => NodePath.join(folder, `main.${index}.log`);
  let bytes = 0;
  try {
    NodeFS.mkdirSync(folder, { recursive: true, mode: 0o700 });
    bytes = NodeFS.statSync(file).size;
  } catch {
    bytes = 0;
  }
  const turnOver = () => {
    NodeFS.rmSync(older(kept), { force: true });
    for (let index = kept - 1; index >= 1; index -= 1) {
      if (NodeFS.existsSync(older(index))) NodeFS.renameSync(older(index), older(index + 1));
    }
    NodeFS.renameSync(file, older(1));
    bytes = 0;
  };
  return {
    file,
    write: (text) => {
      const line = redact(text);
      const size = Buffer.byteLength(line);
      try {
        if (bytes > 0 && bytes + size > maxBytes) turnOver();
        NodeFS.appendFileSync(file, line, { mode: 0o600 });
        bytes += size;
      } catch {
        bytes = 0;
      }
    },
  };
};

// Sends everything the process writes to stdout and stderr also to the log file, each line with
// the process's PID, so the run that starts again after a change of networks is told apart.
export const teeProcessOutput = (log: RotatingLog): void => {
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream) as (...args: Array<unknown>) => boolean;
    stream.write = ((chunk: unknown, ...rest: Array<unknown>) => {
      log.write(`[${process.pid}] ${String(chunk)}`);
      return write(chunk, ...rest);
    }) as typeof stream.write;
  }
};
