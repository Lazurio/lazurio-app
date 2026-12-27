// End-to-end: the helper processes (`lazurio-tailnet` and `lazurio-device`) do not inherit the
// main process's listening sockets or other file descriptors (such as DevTools or Chromium profile
// files). Starts Electron with `--remote-debugging-port` gated right after both helpers are ready,
// inspects each helper's open descriptors/listening sockets on Linux, macOS, and Windows, and quits
// cleanly.
// @effect-diagnostics-next-line nodeBuiltinImport:off - Launches Electron and inspects OS tools.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Reads /proc on Linux and writes the start gate.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Verifies Electron answers on the DevTools port.
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolves the app and temp data folder.
import * as NodePath from "node:path";

import { afterAll, assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@lazurio/app-shared/HostProcess";
import * as Effect from "effect/Effect";

import { removeUserData, temporaryUserData } from "./user-data.ts";

const APP_DIRECTORY = NodePath.resolve(import.meta.dirname, "..");
const ELECTRON = NodeModule.createRequire(import.meta.url)("electron") as string;
const SANDBOX = process.env["LAZURIO_APP_E2E_OS_SANDBOX"] === "true" ? [] : ["--no-sandbox"];
// Octal O_CLOEXEC bit in Linux /proc/<pid>/fdinfo/<fd> `flags:`.
const LINUX_O_CLOEXEC = 0o2000000;

const userData = temporaryUserData();
const gate = NodePath.join(userData, "start-gate");

interface Started {
  readonly child: NodeChildProcess.ChildProcess;
  readonly output: Array<string>;
  readonly exit: Promise<number | null>;
}

const start = (args: ReadonlyArray<string>): Started => {
  const output: Array<string> = [];
  const child = NodeChildProcess.spawn(ELECTRON, [APP_DIRECTORY, ...SANDBOX, ...args], {
    env: {
      ...process.env,
      LAZURIO_APP_E2E: "true",
      LAZURIO_APP_E2E_USER_DATA: userData,
      LAZURIO_APP_E2E_START_GATE: gate,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  const exit = new Promise<number | null>((resolve) => child.once("exit", resolve));
  return { child, output, exit };
};

const outputLine = (started: Started, line: string): Promise<string> =>
  new Promise((resolve) => {
    const check = () => {
      const written = started.output.join("");
      if (!written.includes(line)) return;
      started.child.stdout?.off("data", check);
      resolve(written);
    };
    started.child.stdout?.on("data", check);
    check();
  });

const freeLoopbackPort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("expected a TCP address"));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error !== undefined) reject(error);
        else resolve(port);
      });
    });
  });

const devToolsStatus = (port: number): Promise<number> =>
  new Promise((resolve, reject) => {
    const request = NodeHttp.get(`http://127.0.0.1:${port}/json/version`, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.once("error", reject);
  });

const readDirSafe = (directory: string): ReadonlyArray<string> => {
  try {
    return NodeFS.readdirSync(directory);
  } catch {
    return [];
  }
};

const readLinkSafe = (target: string): string | undefined => {
  try {
    return NodeFS.readlinkSync(target);
  } catch {
    return undefined;
  }
};

const readCloexecFlag = (pid: number, fd: string): boolean | undefined => {
  try {
    const info = NodeFS.readFileSync(`/proc/${pid}/fdinfo/${fd}`, "utf8");
    const match = /^flags:\s*([0-7]+)/mu.exec(info);
    if (match?.[1] === undefined) return undefined;
    return (Number.parseInt(match[1], 8) & LINUX_O_CLOEXEC) !== 0;
  } catch {
    return undefined;
  }
};

const devToolsSocketInodeLinux = (port: number): string | undefined => {
  const portHex = port.toString(16).toUpperCase().padStart(4, "0");
  const expectedLocal = `0100007F:${portHex}`;
  const table = NodeFS.readFileSync("/proc/net/tcp", "utf8");
  for (const line of table.split(/\r?\n/u).slice(1)) {
    const columns = line.trim().split(/\s+/u);
    // Column 1 is local_address, column 3 is state ("0A" = TCP_LISTEN), column 9 is socket inode.
    if (columns[1] === expectedLocal && columns[3] === "0A" && columns[9] !== undefined) {
      return `socket:[${columns[9]}]`;
    }
  }
  return undefined;
};

const verifyLinux = (
  mainPid: number,
  helpers: Readonly<Record<string, number>>,
  port: number,
): void => {
  const mainTargets = new Set<string>();
  for (const fd of readDirSafe(`/proc/${mainPid}/fd`)) {
    const target = readLinkSafe(`/proc/${mainPid}/fd/${fd}`);
    if (target === undefined || target === "/dev/null" || target.startsWith("anon_inode:")) {
      continue;
    }
    mainTargets.add(target);
  }

  const devToolsSocket = devToolsSocketInodeLinux(port);
  assert.isDefined(devToolsSocket, `expected listening TCP socket on 127.0.0.1:${port}`);
  if (devToolsSocket !== undefined) {
    assert.isTrue(
      mainTargets.has(devToolsSocket),
      `expected main process ${mainPid} to hold ${devToolsSocket}`,
    );
  }

  for (const [name, pid] of Object.entries(helpers)) {
    for (const fd of readDirSafe(`/proc/${pid}/fd`)) {
      if (Number(fd) <= 2) continue;
      const cloexec = readCloexecFlag(pid, fd);
      const target = readLinkSafe(`/proc/${pid}/fd/${fd}`);
      assert.isTrue(
        cloexec,
        `${name} (pid ${pid}) holds fd ${fd} (${target ?? "unknown"}) without O_CLOEXEC`,
      );
      if (target !== undefined) {
        assert.notStrictEqual(
          target,
          devToolsSocket,
          `${name} (pid ${pid}) inherited main DevTools socket ${target}`,
        );
        assert.isFalse(
          mainTargets.has(target),
          `${name} (pid ${pid}) shares fd ${fd} (${target}) with main process ${mainPid}`,
        );
      }
    }
  }
};

const verifyMacOS = (helpers: Readonly<Record<string, number>>, port: number): void => {
  for (const [name, pid] of Object.entries(helpers)) {
    const lsof = NodeChildProcess.spawnSync("/usr/sbin/lsof", ["-nP", "-p", String(pid)], {
      encoding: "utf8",
    });
    assert.strictEqual(lsof.status, 0, `lsof failed for ${name}: ${lsof.stderr}`);
    const lines = lsof.stdout.split(/\r?\n/u);
    for (const line of lines) {
      if (line.includes("(LISTEN)")) {
        assert.notInclude(
          line,
          `:${port} `,
          `${name} (pid ${pid}) inherited DevTools listening port ${port}: ${line}`,
        );
        if (name === "lazurio-device") {
          assert.notInclude(
            line,
            "TCP",
            `lazurio-device (pid ${pid}) should hold no listening TCP socket: ${line}`,
          );
        }
      }
      assert.notInclude(
        line,
        userData,
        `${name} (pid ${pid}) inherited a main profile file: ${line}`,
      );
    }
  }
};

const verifyWindows = (
  mainPid: number,
  helpers: Readonly<Record<string, number>>,
  port: number,
): void => {
  const netstatPath = NodePath.join(
    process.env["SystemRoot"] ?? "C:\\Windows",
    "System32",
    "netstat.exe",
  );
  const netstat = NodeChildProcess.spawnSync(netstatPath, ["-ano", "-p", "TCP"], {
    encoding: "utf8",
  });
  assert.strictEqual(netstat.status, 0, `netstat failed: ${netstat.stderr}`);
  const listening = netstat.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.includes("LISTENING"))
    .map((line) => {
      const parts = line.split(/\s+/u);
      return {
        localAddress: parts[1] ?? "",
        pid: Number(parts.at(-1)),
      };
    });

  const devToolsOwners = listening
    .filter((entry) => entry.localAddress.endsWith(`:${port}`))
    .map((entry) => entry.pid);
  assert.include(
    devToolsOwners,
    mainPid,
    `expected main process ${mainPid} listening on port ${port}`,
  );
  for (const [name, pid] of Object.entries(helpers)) {
    assert.notInclude(
      devToolsOwners,
      pid,
      `${name} (pid ${pid}) inherited DevTools listening port ${port}`,
    );
  }
  const devicePid = helpers["lazurio-device"];
  if (devicePid !== undefined) {
    assert.deepStrictEqual(
      listening.filter((entry) => entry.pid === devicePid),
      [],
      "lazurio-device should hold no listening TCP socket",
    );
  }
};

let running: Started | undefined;

afterAll(async () => {
  NodeFS.writeFileSync(gate, "");
  if (running !== undefined && running.child.exitCode === null) {
    running.child.kill("SIGTERM");
    await running.exit;
  }
  removeUserData(userData);
});

describe("Lazurio App helper descriptor isolation", () => {
  it.effect(
    "does not let helpers hold the main process's listening sockets or extra descriptors",
    () =>
      Effect.flatMap(HostProcess.Platform, (platform) =>
        Effect.promise(async () => {
          const port = await freeLoopbackPort();
          running = start([`--remote-debugging-port=${port}`]);
          const gated = await outputLine(running, "lazurio-app-e2e start-gated");
          const mainPid = running.child.pid;
          if (mainPid === undefined) return assert.fail("expected Electron main PID");

          const helpers: Record<string, number> = {};
          for (const match of gated.matchAll(/lazurio-app-e2e helper (\S+) (\d+)/gu)) {
            const name = match[1];
            const pid = Number(match[2]);
            if (name !== undefined && Number.isInteger(pid)) helpers[name] = pid;
          }
          assert.hasAllKeys(helpers, ["lazurio-tailnet", "lazurio-device"]);

          // Confirm the main process actually opened the DevTools listening socket before checking
          // that neither helper holds it.
          const status = await devToolsStatus(port);
          assert.strictEqual(status, 200, `DevTools port ${port} answered ${status}`);

          if (platform === "linux") {
            verifyLinux(mainPid, helpers, port);
          } else if (platform === "darwin") {
            verifyMacOS(helpers, port);
          } else if (platform === "win32") {
            verifyWindows(mainPid, helpers, port);
          }

          // Ask the gated app to quit cleanly across all platforms, including Windows.
          const quit = start(["--quit"]);
          assert.strictEqual(await quit.exit, 0);
          await outputLine(running, "lazurio-app-e2e quit-held");
          NodeFS.writeFileSync(gate, "");
          assert.strictEqual(await running.exit, 0);
        }),
      ),
  );
});
