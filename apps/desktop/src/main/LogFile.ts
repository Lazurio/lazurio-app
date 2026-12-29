// @effect-diagnostics-next-line nodeBuiltinImport:off - Written synchronously from stdout's write, where no Effect runs.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The same synchronous writer's paths.
import * as NodePath from "node:path";

// The main process's JavaScript log also in `logs/main.log` in the app's data folder, since a start
// from the Dock, Finder or the Start menu loses stdout and stderr. Whole lines only, each redacted
// and at most MAX_BYTES; the file turns over at MAX_BYTES and keeps KEPT older files.

export const LOG_FOLDER = "logs";
export const LOG_FILE = "main.log";
const MAX_BYTES = 1_000_000;
const KEPT = 3;
const TRUNCATED = " <truncated>\n";

const KEYS =
  "code|state|session_state|token|access_token|refresh_token|id_token|handOver|hand_over|password|secret|wsTicket|ws_ticket|dpop|bootstrapCredential|bootstrap_credential";

// What looks like a secret or a sign-in's return: a bearer or DPoP authorization token, a JWT, the
// code, state, token, hand-over, password, secret, WebSocket ticket, DPoP proof or bootstrap
// credential of a query or a JSON or quoted field (its whole value), a control server's registration
// or key, and any value of 40 or more base64url characters.
const SECRETS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer <redacted>"],
  [/\b(Authorization["']?\s*:\s*["']?DPoP\s+)[A-Za-z0-9._~+/=-]+/giu, "$1<redacted>"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/gu, "<redacted-jwt>"],
  [
    new RegExp(
      `\\b(${KEYS})(["']?\\s*[=:]\\s*)("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*')`,
      "giu",
    ),
    '$1$2"<redacted>"',
  ],
  [
    new RegExp(`\\b(${KEYS})(["']?\\s*[=:]\\s*)["'](?!<redacted>")[^\\n]*`, "giu"),
    '$1$2"<redacted>',
  ],
  [new RegExp(`\\b(${KEYS})(["']?\\s*[=:]\\s*)(?!["'<])[^\\s&"',}\\]]+`, "giu"), "$1$2<redacted>"],
  // A network's registration or key: whoever has it can take the node or join.
  [/\bhskey-[A-Za-z0-9_-]+/gu, "<redacted>"],
  [/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_-])/gu, "<redacted>"],
];

export const redact = (line: string): string =>
  SECRETS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), line);

// A record cut to `maxBytes`, marked as cut.
const bounded = (record: string, maxBytes: number): string => {
  const bytes = Buffer.from(record);
  if (bytes.length <= maxBytes) return record;
  const room = Math.max(0, maxBytes - Buffer.byteLength(TRUNCATED));
  return `${bytes.subarray(0, room).toString("utf8").replace(/�+$/u, "")}${TRUNCATED}`;
};

export interface RotatingLog {
  readonly file: string;
  // Appends one whole record, redacted and bounded.
  readonly write: (record: string) => void;
}

// Appends to `<folder>/main.log`, turning it over to main.1.log … main.<kept>.log before a record
// would pass `maxBytes`. A file that cannot be written changes nothing for the app.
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
    write: (record) => {
      const line = bounded(redact(record), maxBytes);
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

// Collects one stream's writes into whole lines, so a secret split across writes is redacted as
// one. A line that grows past `maxBytes` is left out whole, up to its newline, with a note in its
// place, since a part of it could hold a secret cut in two. What is left at the end is written.
export const lineWriter = (
  emit: (line: string) => void,
  maxBytes = MAX_BYTES,
): { readonly push: (chunk: string) => void; readonly flush: () => void } => {
  let pending = "";
  let discarding = false;
  const leftOut = () => emit(`<a line longer than ${maxBytes} bytes, left out>\n`);
  return {
    push: (chunk) => {
      let rest = chunk;
      let end = rest.indexOf("\n");
      while (end !== -1) {
        if (discarding) {
          discarding = false;
        } else {
          emit(pending + rest.slice(0, end + 1));
        }
        pending = "";
        rest = rest.slice(end + 1);
        end = rest.indexOf("\n");
      }
      if (discarding) return;
      pending += rest;
      if (Buffer.byteLength(pending) > maxBytes) {
        pending = "";
        discarding = true;
        leftOut();
      }
    },
    flush: () => {
      if (!discarding && pending !== "") emit(`${pending}\n`);
      pending = "";
      discarding = false;
    },
  };
};

// Sends what the main process's JavaScript writes to stdout and stderr also to the log file, each
// line with the process's PID, so the run that starts again after a change of networks is told
// apart. Native code writing to the descriptors directly does not pass here.
export const teeProcessOutput = (log: RotatingLog): void => {
  for (const stream of [process.stdout, process.stderr]) {
    const lines = lineWriter((line) => log.write(`[${process.pid}] ${line}`));
    const write = stream.write.bind(stream) as (...args: Array<unknown>) => boolean;
    stream.write = ((chunk: unknown, ...rest: Array<unknown>) => {
      lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString());
      return write(chunk, ...rest);
    }) as typeof stream.write;
    process.once("exit", lines.flush);
  }
};

// Where the log lies, for Copy status, without the user's name: the actual file under the app's
// data path, its start written as %APPDATA% on Windows or ~ for the home folder.
export const displayPath = (
  file: string,
  places: { readonly home: string; readonly appData: string; readonly platform: string },
): string => {
  const under = (root: string) =>
    root !== "" && (file === root || file.startsWith(`${root}/`) || file.startsWith(`${root}\\`));
  if (places.platform === "win32" && under(places.appData)) {
    return `%APPDATA%${file.slice(places.appData.length)}`;
  }
  if (under(places.home)) return `~${file.slice(places.home.length)}`;
  return file;
};
