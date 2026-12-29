// @effect-diagnostics-next-line nodeBuiltinImport:off - Reads what the synchronous writer wrote.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The same files' paths.
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { displayPath, LOG_FILE, lineWriter, redact, rotatingLog } from "./LogFile.ts";

describe("LogFile.redact", () => {
  it("removes tokens, JWTs, sign-in returns and hand-overs", () => {
    const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhZGEiLCJleHAiOjF9.c2lnbmF0dXJlLXZhbHVl";
    const handOver = "A".repeat(43);
    const lines = [
      `authorization: Bearer ${jwt}`,
      `id_token ${jwt}`,
      "GET /callback/abc?code=0f9c-secret-code&state=s1t2a3t4e5&session_state=xyz&iss=https%3A%2F%2Fauth",
      `{"handOver":"${handOver}","expiresIn":60}`,
      `refresh_token=${"r".repeat(20)}`,
      `wss://t3code.example.lazurio.io/ws?wsTicket=short-ticket-123&dpop=proof-abc`,
      `ws_ticket=ws-short-456`,
      `authorization: DPoP short-dpop-access-789`,
      `{"authorization":"DPoP json-dpop-access-321"}`,
      `DPoP: header-proof-xyz`,
      `{"bootstrapCredential":"boot-cred-111","bootstrap_credential":"boot-cred-222"}`,
      `https://hs.example.lazurio.io/register/hskey-authreq-${"Ab3_".repeat(6)}`,
      `a value ${"Zz09_-".repeat(8)} alone`,
    ];
    for (const line of lines) {
      const clean = redact(line);
      assert.notInclude(clean, jwt, line);
      assert.notInclude(clean, handOver, line);
      assert.notInclude(clean, "0f9c-secret-code", line);
      assert.notInclude(clean, "s1t2a3t4e5", line);
      assert.notInclude(clean, "r".repeat(20), line);
      assert.notInclude(clean, "short-ticket-123", line);
      assert.notInclude(clean, "proof-abc", line);
      assert.notInclude(clean, "ws-short-456", line);
      assert.notInclude(clean, "short-dpop-access-789", line);
      assert.notInclude(clean, "json-dpop-access-321", line);
      assert.notInclude(clean, "header-proof-xyz", line);
      assert.notInclude(clean, "boot-cred-111", line);
      assert.notInclude(clean, "boot-cred-222", line);
      assert.notInclude(clean, "Ab3_".repeat(6), line);
      assert.notInclude(clean, "Zz09_-".repeat(8), line);
      assert.include(clean, "redacted", line);
    }
  });

  it("removes the whole quoted value of a secret field", () => {
    assert.strictEqual(
      redact(`{"password":"alpha beta","name":"ada"}`),
      `{"password":"<redacted>","name":"ada"}`,
    );
    assert.strictEqual(redact("secret: 'one two three'"), `secret: "<redacted>"`);
    assert.strictEqual(redact(`{"token": "a\\"b c"}`), `{"token": "<redacted>"}`);
  });

  it("keeps the log's ordinary words, network names and codes", () => {
    for (const line of [
      "[21:27:37.766] INFO (#34): auth: network directory read { networks: 1 }",
      "network directory not read { reason: 'network directory: inconsistent (HTTP 503)' }",
      "network directory saved { tailnets: [ 'lazurioexampleorganization' ] }",
      "device hand-over: unknown-environment (HTTP 404) not_found",
      "native chat: DPoP session expired",
    ]) {
      assert.strictEqual(redact(line), line);
    }
  });
});

describe("LogFile.RotatingLog", () => {
  it("writes redacted lines and turns the file over, keeping the older ones", () => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lazurio-log-"));
    try {
      const log = rotatingLog(NodePath.join(folder, "logs"), 100, 2);
      for (let line = 0; line < 12; line += 1) {
        log.write(`line ${line} Bearer secret-${line}\n`);
      }
      const files = NodeFS.readdirSync(NodePath.join(folder, "logs")).sort();
      assert.deepStrictEqual(files, ["main.1.log", "main.2.log", LOG_FILE]);
      const text = files
        .map((file) => NodeFS.readFileSync(NodePath.join(folder, "logs", file), "utf8"))
        .join("");
      assert.notInclude(text, "secret-");
      assert.include(text, "line 11 Bearer <redacted>");
      for (const file of files) {
        assert.isAtMost(NodeFS.statSync(NodePath.join(folder, "logs", file)).size, 100);
      }
      // POSIX file modes; Windows reports 0o666 for any writable file.
      const mode = NodeFS.statSync(log.file).mode & 0o777;
      assert.include([0o600, 0o666], mode);
    } finally {
      NodeFS.rmSync(folder, { recursive: true, force: true });
    }
  });
});

const inFolder = (test: (folder: string) => void) => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "lazurio-log-"));
  try {
    test(folder);
  } finally {
    NodeFS.rmSync(folder, { recursive: true, force: true });
  }
};

describe("LogFile.lineWriter", () => {
  // The Device helper's line for a failed tool call (helpers/device/src/tool_failure.rs): its code
  // goes under `error`, since every `code=` here is a sign-in's code and is hidden. Written through
  // the real log, every engine code and delivery stays readable.
  it("keeps the Device helper's failed tool call lines whole, every code and delivery", () => {
    const codes = [
      "PERM_DENIED",
      "ELEMENT_NOT_FOUND",
      "APP_NOT_FOUND",
      "ACTION_FAILED",
      "ACTION_NOT_SUPPORTED",
      "STALE_REF",
      "AMBIGUOUS_TARGET",
      "WINDOW_NOT_FOUND",
      "PLATFORM_NOT_SUPPORTED",
      "TIMEOUT",
      "INVALID_ARGS",
      "NOTIFICATION_NOT_FOUND",
      "SNAPSHOT_NOT_FOUND",
      "SANDBOX_NOT_FOUND",
      "POLICY_DENIED",
      "APP_UNRESPONSIVE",
      "INTERNAL",
      "other",
    ];
    const deliveries = [
      "unknown",
      "not_delivered",
      "delivery_uncertain",
      "delivered_unverified",
      "delivered_verified",
      "other",
    ];
    const lines = [
      ...codes.flatMap((code) =>
        deliveries.map(
          (delivery) =>
            `[lazurio-device] engine: tool call failed: tool=desktop_dismiss_all_notifications error=${code} delivery=${delivery}`,
        ),
      ),
      "[lazurio-device] engine: tool call failed: tool=other error=other delivery=unknown",
      "[lazurio-device] engine: 40 more failed tool calls were not written",
      "[lazurio-device] engine: agent-desktop mcp: tool=screenshot level=WARN module=agent_desktop_macos::system::screenshot codes=TIMEOUT,STALE_REF",
    ];
    inFolder((folder) => {
      const log = rotatingLog(folder);
      for (const line of lines) log.write(`${line}\n`);
      assert.strictEqual(
        NodeFS.readFileSync(log.file, "utf8"),
        lines.map((line) => `${line}\n`).join(""),
      );
    });
    // Why the key is not `code`: the log hides a sign-in's code, whatever follows it.
    assert.strictEqual(
      redact("engine: tool call failed: tool=desktop_click code=SNAPSHOT_NOT_FOUND"),
      "engine: tool call failed: tool=desktop_click code=<redacted>",
    );
  });

  it("redacts a secret split across writes, as the file holds it", () => {
    inFolder((folder) => {
      const log = rotatingLog(folder);
      const lines = lineWriter(log.write);
      for (const chunk of ["auth: token", "=demo-", "secret and more\n", "pass", "word: hunter2"]) {
        lines.push(chunk);
      }
      lines.flush();
      const text = NodeFS.readFileSync(log.file, "utf8");
      assert.notInclude(text, "demo-secret");
      assert.notInclude(text, "hunter2");
      assert.strictEqual(text, "auth: token=<redacted> and more\npassword: <redacted>\n");
    });
  });

  it("writes a quoted secret of a JSON line whole into the file", () => {
    inFolder((folder) => {
      const log = rotatingLog(folder);
      const lines = lineWriter(log.write);
      lines.push(`{"password":"alpha `);
      lines.push(`beta"}\n`);
      assert.strictEqual(NodeFS.readFileSync(log.file, "utf8"), `{"password":"<redacted>"}\n`);
    });
  });
});

describe("LogFile.lineWriter with a line past the limit", () => {
  it("leaves out the whole line, so a secret split after the limit never reaches the file", () => {
    inFolder((folder) => {
      const log = rotatingLog(folder);
      const lines = lineWriter(log.write, 100);
      lines.push(`${"x ".repeat(60)}password=`);
      lines.push("demo-secret and the rest\n");
      lines.push(`{"password":"abc${"y".repeat(200)}`);
      lines.push(`def ghi"}\n`);
      lines.push("next line\n");
      lines.flush();
      const text = NodeFS.readFileSync(log.file, "utf8");
      assert.notInclude(text, "demo-secret");
      assert.notInclude(text, "abc");
      assert.notInclude(text, "ghi");
      assert.strictEqual(
        text,
        "<a line longer than 100 bytes, left out>\n".repeat(2) + "next line\n",
      );
    });
  });

  it("redacts an open quoted secret whose value holds the other quote", () => {
    inFolder((folder) => {
      const log = rotatingLog(folder);
      for (const open of [`password="alpha' beta`, `token='alpha" beta`, `{"secret": "a\\" b' c`]) {
        const lines = lineWriter(log.write);
        lines.push(open);
        lines.flush();
      }
      const text = NodeFS.readFileSync(log.file, "utf8");
      assert.notInclude(text, "alpha");
      assert.notInclude(text, "beta");
      assert.notInclude(text, " c\n");
      assert.strictEqual(text, `password="<redacted>\ntoken="<redacted>\n{"secret": "<redacted>\n`);
    });
  });

  it("redacts a quoted secret that the end of the run leaves open", () => {
    inFolder((folder) => {
      const log = rotatingLog(folder);
      const lines = lineWriter(log.write);
      lines.push(`auth: password="abc def`);
      lines.flush();
      const text = NodeFS.readFileSync(log.file, "utf8");
      assert.notInclude(text, "abc");
      assert.strictEqual(text, `auth: password="<redacted>\n`);
    });
  });
});

describe("LogFile bounds", () => {
  it("cuts a record longer than the limit, also into an empty file", () => {
    inFolder((folder) => {
      const log = rotatingLog(folder, 100, 2);
      log.write(`${"x ".repeat(80)}\n`);
      const text = NodeFS.readFileSync(log.file, "utf8");
      assert.isAtMost(Buffer.byteLength(text), 100);
      assert.isTrue(text.endsWith("<truncated>\n"));
    });
  });
});

describe("LogFile.displayPath", () => {
  it("writes the home folder as ~ and Windows' application data as %APPDATA%", () => {
    assert.strictEqual(
      displayPath("/home/ada/xdg/Lazurio App/logs/main.log", {
        home: "/home/ada",
        appData: "/home/ada/xdg",
        platform: "linux",
      }),
      "~/xdg/Lazurio App/logs/main.log",
    );
    assert.strictEqual(
      displayPath("/srv/data/Lazurio App/logs/main.log", {
        home: "/home/ada",
        appData: "/srv/data",
        platform: "linux",
      }),
      "/srv/data/Lazurio App/logs/main.log",
    );
    assert.strictEqual(
      displayPath("C:\\Users\\ada\\AppData\\Roaming\\Lazurio App\\logs\\main.log", {
        home: "C:\\Users\\ada",
        appData: "C:\\Users\\ada\\AppData\\Roaming",
        platform: "win32",
      }),
      "%APPDATA%\\Lazurio App\\logs\\main.log",
    );
  });
});
