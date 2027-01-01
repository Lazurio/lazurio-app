// End-to-end tests only (main.ts, LAZURIO_APP_E2E_TAILNET_HELPER): lazurio-tailnet's protocol without
// tsnet. A node needs a sign-in at once and runs once a GET of LAZURIO_FAKE_RUNNING_URL answers.
// With LAZURIO_FAKE_UPSTREAM its proxy tunnels every CONNECT there, as the real one does.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test compares state keys by digest.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The test's switch is a file on disk.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The fake proxy is a plain HTTP server.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { decodeFrames, encodeFrame } from "@lazurio/app-contracts/framing";
import { AppMessageSchema, HelperMessageSchema } from "@lazurio/app-contracts/helper/v1";

const runningUrl = process.env["LAZURIO_FAKE_RUNNING_URL"];
const upstream = process.env["LAZURIO_FAKE_UPSTREAM"];
// LAZURIO_FAKE_FAIL_FIRST_CONNECT: the first tunnel fails as one to a node that cannot reach
// its peer yet.
let failNextConnect = process.env["LAZURIO_FAKE_FAIL_FIRST_CONNECT"] === "true";
// LAZURIO_FAKE_REFUSE_WHILE: every tunnel fails while this file exists, as a node's whose Device
// the Organization has not approved yet, and works once the test removes it.
const refuseWhile = process.env["LAZURIO_FAKE_REFUSE_WHILE"];
// LAZURIO_FAKE_STARTED_FILE: a line for each node started, its tailnet and its state key's SHA-256.
const startedFile = process.env["LAZURIO_FAKE_STARTED_FILE"];
// LAZURIO_FAKE_NEW_NODES: the start of every node finds no state of it, as of a new one.
const newNodes = process.env["LAZURIO_FAKE_NEW_NODES"] === "true";
// The address of a node's registration, in Headscale's form; each request brings another one.
const loginUrls = new Map<string, { readonly controlUrl: string; asked: number }>();
const loginUrlOf = (tailnet: string): string => {
  const node = loginUrls.get(tailnet);
  return node === undefined
    ? ""
    : `${node.controlUrl}/register/hskey-authreq-${String(node.asked).padStart(24, "e")}`;
};
const CREDENTIALS = `Basic ${btoa("e2e:e2e")}`;
// LAZURIO_FAKE_SLOW_PLAIN_CHALLENGE_MS: the challenge to a plain HTTP request comes this late.
const slowPlainChallenge = Number(process.env["LAZURIO_FAKE_SLOW_PLAIN_CHALLENGE_MS"] ?? "0");
// LAZURIO_FAKE_ANSWERED_URL: a GET to it once a plain request came with the credentials.
const answeredUrl = process.env["LAZURIO_FAKE_ANSWERED_URL"];

// The proxy asks for its credentials as the real one does, then tunnels to the upstream.
const startProxy = async (target: string): Promise<number> => {
  const [host = "", port = ""] = target.split(":");
  // As the real proxy: the challenge first, for every request, and only CONNECT after it.
  const proxy = NodeHttp.createServer((request, response) => {
    if (request.headers["proxy-authorization"] !== CREDENTIALS) {
      // @effect-diagnostics-next-line globalTimers:off - The fake proxy answers late on purpose.
      setTimeout(() => {
        response.writeHead(407, { "proxy-authenticate": 'Basic realm="Lazurio App"' });
        response.end();
      }, slowPlainChallenge);
      return;
    }
    response.writeHead(405);
    response.end();
    // @effect-diagnostics-next-line globalFetch:off - A fixture outside Effect, as small as it can be.
    if (answeredUrl !== undefined) void fetch(answeredUrl).catch(() => undefined);
  });
  proxy.on("connect", (request: NodeHttp.IncomingMessage, client: NodeNet.Socket) => {
    if (request.headers["proxy-authorization"] !== CREDENTIALS) {
      client.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Lazurio App"\r\nContent-Length: 0\r\n\r\n',
      );
      return;
    }
    if (refuseWhile !== undefined && NodeFS.existsSync(refuseWhile)) {
      client.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (failNextConnect) {
      failNextConnect = false;
      client.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const tunnel = NodeNet.connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      tunnel.pipe(client);
      client.pipe(tunnel);
    });
    tunnel.on("error", () => client.destroy());
    client.on("error", () => tunnel.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const address = proxy.address();
  return address !== null && typeof address === "object" ? address.port : 9;
};

const send = (message: MessageInitShape<typeof HelperMessageSchema>) => {
  process.stdout.write(encodeFrame(HelperMessageSchema, create(HelperMessageSchema, message)));
};

const reportNeedsLogin = (tailnet: string) => {
  send({
    requestId: 0n,
    kind: {
      case: "nodeState",
      value: {
        tailnet,
        state: { case: "needsLogin", value: { loginUrl: loginUrlOf(tailnet) } },
      },
    },
  });
};

const reportRunningWhenTold = async (tailnet: string) => {
  if (runningUrl === undefined) return;
  // @effect-diagnostics-next-line globalFetch:off - A fixture outside Effect, as small as it can be.
  const answer = await fetch(`${runningUrl}?tailnet=${encodeURIComponent(tailnet)}`);
  if (!answer.ok) throw new Error(`the test's control answered ${answer.status}`);
  send({
    requestId: 0n,
    kind: {
      case: "nodeState",
      value: {
        tailnet,
        state: {
          case: "running",
          value: {
            addresses: ["100.64.0.99", "fd7a:115c:a1e0::63"],
            name: "e2e-app",
            nodeKey: `nodekey:${"01".repeat(32)}`,
          },
        },
      },
    },
  });
};

send({
  requestId: 0n,
  kind: {
    case: "hello",
    value: { protocolVersion: 1, helperName: "lazurio-tailnet", helperVersion: "0.0.0-e2e" },
  },
});
send({
  requestId: 0n,
  kind: {
    case: "proxyEndpoint",
    value: {
      host: "127.0.0.1",
      port: upstream === undefined ? 9 : await startProxy(upstream),
      username: "e2e",
      password: "e2e",
    },
  },
});

for await (const message of decodeFrames(AppMessageSchema, process.stdin)) {
  switch (message.kind.case) {
    case "ping":
      send({
        requestId: message.requestId,
        kind: { case: "pong", value: { nonce: message.kind.value.nonce } },
      });
      break;
    case "shutdown":
      process.exit(0);
      break;
    case "startNode": {
      const { tailnet, controlUrl, stateKey } = message.kind.value;
      if (startedFile !== undefined) {
        const digest = NodeCrypto.createHash("sha256").update(stateKey).digest("hex");
        NodeFS.appendFileSync(startedFile, `${tailnet} ${digest}\n`);
      }
      send({
        requestId: message.requestId,
        kind: {
          case: "nodeState",
          value: { tailnet, state: { case: "starting", value: { hadNoState: newNodes } } },
        },
      });
      loginUrls.set(tailnet, { controlUrl, asked: 0 });
      reportNeedsLogin(tailnet);
      // A failure here ends the helper, and the test sees no "running".
      reportRunningWhenTold(tailnet).catch((error: unknown) => {
        process.stderr.write(`fake-tailnet-helper: ${String(error)}\n`);
        process.exit(1);
      });
      break;
    }
    case "requestLogin": {
      const { tailnet } = message.kind.value;
      const node = loginUrls.get(tailnet);
      if (node !== undefined) node.asked += 1;
      send({ requestId: message.requestId, kind: { case: "loginRequested", value: {} } });
      reportNeedsLogin(tailnet);
      break;
    }
    case undefined:
      send({
        requestId: message.requestId,
        kind: {
          case: "failure",
          value: { code: "unknown_request", message: "the fake serves no such request" },
        },
      });
      break;
  }
}

// The app closed its end, as the real helper takes it: the proxy must not keep the process alive.
process.exit(0);
