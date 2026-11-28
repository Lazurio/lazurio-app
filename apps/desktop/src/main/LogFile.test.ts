// @effect-diagnostics-next-line nodeBuiltinImport:off - Reads what the synchronous writer wrote.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The same files' paths.
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { LOG_FILE, redact, rotatingLog } from "./LogFile.ts";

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
      `a value ${"Zz09_-".repeat(8)} alone`,
    ];
    for (const line of lines) {
      const clean = redact(line);
      assert.notInclude(clean, jwt, line);
      assert.notInclude(clean, handOver, line);
      assert.notInclude(clean, "0f9c-secret-code", line);
      assert.notInclude(clean, "s1t2a3t4e5", line);
      assert.notInclude(clean, "r".repeat(20), line);
      assert.notInclude(clean, "Zz09_-".repeat(8), line);
      assert.include(clean, "redacted", line);
    }
  });

  it("keeps the log's ordinary words, network names and codes", () => {
    for (const line of [
      "[21:27:37.766] INFO (#34): auth: network directory read { networks: 1 }",
      "network directory not read { reason: 'network directory: inconsistent (HTTP 503)' }",
      "network directory saved { tailnets: [ 'lazurioexampleorganization' ] }",
      "device hand-over: unknown-environment (HTTP 404) not_found",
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
