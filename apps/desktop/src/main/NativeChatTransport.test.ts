// @effect-diagnostics-next-line nodeBuiltinImport:off - Verifies RFC 6455 accept keys and DPoP signatures in tests.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Runs a real local HTTP CONNECT proxy in tests.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Runs a real local TLS + WebSocket upstream server in tests.
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";

import { create } from "@bufbuild/protobuf";
import { ProxyEndpointSchema, type ProxyEndpoint } from "@lazurio/app-contracts/tailnet/v1";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { selfSigned } from "../../e2e/certificate.ts";
import {
  DEFAULT_EXCHANGE_PATH,
  DEFAULT_WS_PATH,
  generateDpopKeyPair,
  makeTransport,
  NativeChatTransport,
  NativeChatTransportError,
  PAIRING_PATH,
  redactUrl,
  SESSION_REVOKE_PATH,
  validateEnvironmentTarget,
  WS_TICKET_PATH,
  type EnvironmentChatTarget,
} from "./NativeChatTransport.ts";
import { proxyForHost, type TailnetConfig } from "./Tailnet.ts";

const isTransportError = Schema.is(NativeChatTransportError);
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

// Unresolvable hostnames: OS DNS cannot resolve these; only the helper CONNECT proxy routes them.
const LAUNCHPAD_HOST = "launchpad.spike-env.example.lazurio.io";
const CHAT_HOST = "t3code.spike-env.example.lazurio.io";
const TARGET: EnvironmentChatTarget = {
  environmentId: "env-spike-01",
  launchpadOrigin: `https://${LAUNCHPAD_HOST}`,
  chatOrigin: `https://${CHAT_HOST}`,
};

const TAILNETS: ReadonlyArray<TailnetConfig> = [
  {
    tailnet: "example-org",
    controlUrl: "https://headscale.example.lazurio.io",
    hostname: "lazurio-app-test",
    domains: ["example.lazurio.io"],
  },
];

const readBody = (request: NodeHttp.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

// Minimal RFC 6455 unmasked server frame encoder for the local TLS WebSocket test server.
const encodeServerFrame = (opcode: number, payload: Uint8Array): Buffer => {
  const length = payload.length;
  let headerLength = 2;
  if (length >= 126 && length <= 0xffff) headerLength += 2;
  else if (length > 0xffff) headerLength += 8;
  const frame = Buffer.alloc(headerLength + length);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (length < 126) {
    frame[1] = length;
  } else if (length <= 0xffff) {
    frame[1] = 126;
    frame.writeUInt16BE(length, 2);
  } else {
    frame[1] = 127;
    frame.writeBigUInt64BE(BigInt(length), 2);
  }
  frame.set(payload, headerLength);
  return frame;
};

interface RecordedRequest {
  readonly method: string;
  readonly host: string | undefined;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly dpop: string | undefined;
  readonly cookie: string | undefined;
  readonly origin: string | undefined;
  readonly body: string;
}

interface UpstreamHarness {
  readonly port: number;
  readonly ca: string;
  readonly requests: Array<RecordedRequest>;
  readonly wsUpgradeUrls: Array<string>;
  readonly wsReceivedMessages: Array<string>;
  readonly openSockets: Set<NodeNet.Socket>;
  readonly settings: {
    redirectPath: string | undefined;
    statusByPath: Record<string, number>;
    overridePairingEnvId: string | undefined;
    overridePairingChatOrigin: string | undefined;
    wsTicketValue: string;
    nowMs: () => number;
  };
}

// Local TLS HTTPS + RFC 6455 WebSocket server presenting a certificate for the given SAN names.
const startUpstreamTlsServer = (sanNames: ReadonlyArray<string>) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly server: NodeHttps.Server; readonly harness: UpstreamHarness }>(
      (resume) => {
        const certificate = selfSigned(sanNames);
        const requests: Array<RecordedRequest> = [];
        const wsUpgradeUrls: Array<string> = [];
        const wsReceivedMessages: Array<string> = [];
        const sockets = new Set<NodeNet.Socket>();
        const settings: UpstreamHarness["settings"] = {
          redirectPath: undefined,
          statusByPath: {},
          overridePairingEnvId: undefined,
          overridePairingChatOrigin: undefined,
          wsTicketValue: "ws-ticket-secret-value-998877",
          nowMs: () => 1_700_000_000_000,
        };

        const server = NodeHttps.createServer(
          { key: certificate.key, cert: certificate.cert },
          (request, response) => {
            void readBody(request).then((body) => {
              const rawUrl = request.url ?? "/";
              const pathOnly = rawUrl.split("?")[0] ?? rawUrl;
              requests.push({
                method: request.method ?? "",
                host: request.headers.host,
                url: rawUrl,
                authorization: request.headers.authorization,
                dpop: typeof request.headers.dpop === "string" ? request.headers.dpop : undefined,
                cookie: request.headers.cookie,
                origin: request.headers.origin,
                body,
              });

              if (settings.redirectPath === pathOnly) {
                response.writeHead(302, {
                  location: `https://${CHAT_HOST}/redirected`,
                  "set-cookie": "session=should-never-persist; HttpOnly",
                });
                response.end();
                return;
              }
              const forcedStatus = settings.statusByPath[pathOnly];
              if (forcedStatus !== undefined) {
                response.writeHead(forcedStatus, { "content-type": "application/json" });
                response.end(JSON.stringify({ error: "forced_status" }));
                return;
              }

              // Always return a Set-Cookie header so tests prove cookies are never persisted or sent.
              const headers = {
                "content-type": "application/json",
                "set-cookie": "lazurio_remote=must-not-be-stored; Path=/; HttpOnly",
              };

              if (pathOnly === PAIRING_PATH) {
                response.writeHead(200, headers);
                response.end(
                  JSON.stringify({
                    environmentId: settings.overridePairingEnvId ?? TARGET.environmentId,
                    chatOrigin: settings.overridePairingChatOrigin ?? TARGET.chatOrigin,
                    bootstrapCredential: "bootstrap-one-time-secret-01",
                    exchangePath: DEFAULT_EXCHANGE_PATH,
                    expiresInSeconds: 60,
                  }),
                );
                return;
              }

              if (pathOnly === DEFAULT_EXCHANGE_PATH) {
                const now = settings.nowMs();
                response.writeHead(200, headers);
                response.end(
                  JSON.stringify({
                    sessionId: "chat-session-gen-1",
                    accessToken: "dpop-access-secret-1",
                    refreshToken: "dpop-refresh-secret-1",
                    accessTokenExpiresInSeconds: 300,
                    sessionExpiresAtMs: now + 8 * 60 * 60 * 1000,
                  }),
                );
                return;
              }

              if (pathOnly === WS_TICKET_PATH) {
                response.writeHead(200, headers);
                response.end(
                  JSON.stringify({
                    ticket: settings.wsTicketValue,
                    expiresInSeconds: 30,
                    wsPath: DEFAULT_WS_PATH,
                  }),
                );
                return;
              }

              if (pathOnly === SESSION_REVOKE_PATH) {
                response.writeHead(204, headers);
                response.end();
                return;
              }

              response.writeHead(404);
              response.end();
            });
          },
        );

        server.on("connection", (socket: NodeNet.Socket) => {
          sockets.add(socket);
          socket.on("close", () => sockets.delete(socket));
        });

        server.on("upgrade", (request: NodeHttp.IncomingMessage, socket: NodeNet.Socket) => {
          sockets.add(socket);
          socket.on("close", () => sockets.delete(socket));
          socket.on("error", () => {
            if (!socket.destroyed) socket.destroy();
          });
          const rawUrl = request.url ?? "/";
          const pathOnly = rawUrl.split("?")[0] ?? rawUrl;
          wsUpgradeUrls.push(rawUrl);
          requests.push({
            method: request.method ?? "GET",
            host: request.headers.host,
            url: rawUrl,
            authorization: request.headers.authorization,
            dpop: typeof request.headers.dpop === "string" ? request.headers.dpop : undefined,
            cookie: request.headers.cookie,
            origin: request.headers.origin,
            body: "",
          });

          if (settings.redirectPath === pathOnly) {
            socket.end("HTTP/1.1 302 Found\r\nLocation: https://evil.example/\r\n\r\n");
            return;
          }
          const forcedStatus = settings.statusByPath[pathOnly];
          if (forcedStatus !== undefined) {
            socket.end(`HTTP/1.1 ${forcedStatus} Refused\r\nContent-Length: 0\r\n\r\n`);
            return;
          }
          const key = request.headers["sec-websocket-key"];
          if (typeof key !== "string") {
            socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
            return;
          }
          const accept = NodeCrypto.createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
          socket.write(
            [
              "HTTP/1.1 101 Switching Protocols",
              "Upgrade: websocket",
              "Connection: Upgrade",
              `Sec-WebSocket-Accept: ${accept}`,
              "Set-Cookie: ws_cookie=ignore-me; HttpOnly",
              "",
              "",
            ].join("\r\n"),
          );

          let buffer: Buffer = Buffer.alloc(0);
          socket.on("data", (chunk: Buffer) => {
            buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
            while (buffer.length >= 2) {
              const first = buffer[0] ?? 0;
              const second = buffer[1] ?? 0;
              const opcode = first & 0x0f;
              const masked = (second & 0x80) !== 0;
              let length = second & 0x7f;
              let offset = 2;
              if (length === 126) {
                if (buffer.length < 4) return;
                length = buffer.readUInt16BE(2);
                offset = 4;
              }
              const maskOffset = offset;
              if (masked) offset += 4;
              if (buffer.length < offset + length) return;
              const payload = Buffer.from(buffer.subarray(offset, offset + length));
              if (masked) {
                const mask = buffer.subarray(maskOffset, maskOffset + 4);
                for (let index = 0; index < payload.length; index += 1) {
                  payload[index] = (payload[index] ?? 0) ^ (mask[index % 4] ?? 0);
                }
              }
              buffer = buffer.subarray(offset + length);
              if (opcode === 0x8) {
                socket.write(encodeServerFrame(0x8, payload));
                socket.end();
                return;
              }
              if (opcode === 0x1) {
                const text = payload.toString("utf8");
                wsReceivedMessages.push(text);
                socket.write(encodeServerFrame(0x1, Buffer.from(`echo:${text}`, "utf8")));
              }
            }
          });
        });

        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          const port = typeof address === "object" && address !== null ? address.port : 0;
          resume(
            Effect.succeed({
              server,
              harness: {
                port,
                ca: certificate.cert,
                requests,
                wsUpgradeUrls,
                wsReceivedMessages,
                openSockets: sockets,
                settings,
              },
            }),
          );
        });
      },
    ),
    ({ server, harness }) =>
      Effect.callback<void>((resume) => {
        for (const socket of harness.openSockets) socket.destroy();
        harness.openSockets.clear();
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      }),
  ).pipe(Effect.map(({ harness }) => harness));

interface ConnectProxyHarness {
  readonly endpoint: ProxyEndpoint;
  readonly connectTargets: Array<string>;
  readonly authFailures: number;
  readonly stop: Effect.Effect<void>;
}

// Real local HTTP CONNECT proxy mirroring helpers/tailnet/proxy.go: requires per-start Basic auth
// and tunnels matched .lazurio.io CONNECT targets to the local TLS upstream without OS DNS.
const startConnectProxy = (upstreamPort: number, username: string, password: string) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly server: NodeHttp.Server; readonly harness: ConnectProxyHarness }>(
      (resume) => {
        const expectedAuth = `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
        const connectTargets: Array<string> = [];
        let authFailures = 0;
        const activeTunnels = new Set<NodeNet.Socket>();

        const server = NodeHttp.createServer((_request, response) => {
          response.writeHead(405);
          response.end("only CONNECT");
        });

        server.on("connection", (socket: NodeNet.Socket) => {
          activeTunnels.add(socket);
          socket.on("close", () => activeTunnels.delete(socket));
        });

        server.on("connect", (request: NodeHttp.IncomingMessage, client: NodeNet.Socket) => {
          if (request.headers["proxy-authorization"] !== expectedAuth) {
            authFailures += 1;
            client.end(
              'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Lazurio App"\r\nContent-Length: 0\r\n\r\n',
            );
            return;
          }
          const authority = request.url ?? request.headers.host ?? "";
          connectTargets.push(authority);
          const upstream = NodeNet.connect(upstreamPort, "127.0.0.1", () => {
            activeTunnels.add(client);
            activeTunnels.add(upstream);
            client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            upstream.pipe(client);
            client.pipe(upstream);
          });
          upstream.on("error", () => {
            if (!client.destroyed) client.destroy();
          });
          client.on("error", () => {
            if (!upstream.destroyed) upstream.destroy();
          });
          upstream.on("close", () => {
            activeTunnels.delete(upstream);
            if (!client.destroyed) client.destroy();
          });
          client.on("close", () => {
            activeTunnels.delete(client);
            if (!upstream.destroyed) upstream.destroy();
          });
        });

        let stopped = false;
        const stop = Effect.callback<void>((done) => {
          if (stopped) {
            done(Effect.void);
            return;
          }
          stopped = true;
          for (const socket of activeTunnels) socket.destroy();
          activeTunnels.clear();
          server.closeAllConnections();
          server.close(() => done(Effect.void));
        });

        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          const port = typeof address === "object" && address !== null ? address.port : 0;
          const endpoint = create(ProxyEndpointSchema, {
            host: "127.0.0.1",
            port,
            username,
            password,
          });
          resume(
            Effect.succeed({
              server,
              harness: {
                endpoint,
                connectTargets,
                get authFailures() {
                  return authFailures;
                },
                stop,
              },
            }),
          );
        });
      },
    ),
    ({ harness }) => harness.stop,
  ).pipe(Effect.map(({ harness }) => harness));

describe("NativeChatTransport URL redaction and target validation", () => {
  it("strips query strings, fragments, and credentials from URLs", () => {
    assert.strictEqual(
      redactUrl(`wss://${CHAT_HOST}/ws?wsTicket=secret-ticket-123&dpop=eyJ.abc.def#section-1`),
      `wss://${CHAT_HOST}/ws`,
    );
    assert.strictEqual(
      redactUrl(`https://user:pass@${LAUNCHPAD_HOST}${PAIRING_PATH}?foo=bar#baz`),
      `https://${LAUNCHPAD_HOST}${PAIRING_PATH}`,
    );
    assert.strictEqual(redactUrl("/ws?wsTicket=secret-ticket-123#frag"), "/ws");
  });

  it.effect(
    "validates authoritative Environment origins and rejects templating or look-alikes",
    () =>
      Effect.gen(function* () {
        const proxy = create(ProxyEndpointSchema, {
          host: "127.0.0.1",
          port: 41000,
          username: "u",
          password: "p",
        });
        const proxyFor = (host: string) => proxyForHost(TAILNETS, proxy, host);

        const valid = yield* validateEnvironmentTarget(TARGET, proxyFor);
        assert.strictEqual(valid.launchpadHost, LAUNCHPAD_HOST);
        assert.strictEqual(valid.chatHost, CHAT_HOST);

        for (const bad of [
          { ...TARGET, environmentId: "../escape" },
          { ...TARGET, launchpadOrigin: `http://${LAUNCHPAD_HOST}` },
          { ...TARGET, launchpadOrigin: `https://evil-lazurio.io` },
          { ...TARGET, launchpadOrigin: `https://${CHAT_HOST}` },
          { ...TARGET, chatOrigin: `https://evil.example.com` },
          { ...TARGET, chatOrigin: `https://${CHAT_HOST}:8443` },
          { ...TARGET, chatOrigin: `https://${CHAT_HOST}/path` },
          { ...TARGET, chatOrigin: `https://${LAUNCHPAD_HOST}` },
        ]) {
          const error = yield* Effect.flip(validateEnvironmentTarget(bad, proxyFor));
          assert.isTrue(isTransportError(error));
          assert.strictEqual(error.reason, "invalid-target");
        }

        // Host outside active tailnet fails closed with no-tailnet-proxy.
        const unserved = yield* Effect.flip(
          validateEnvironmentTarget(
            {
              environmentId: "env-other",
              launchpadOrigin: "https://launchpad.other.other-org.lazurio.io",
              chatOrigin: "https://t3code.other.other-org.lazurio.io",
            },
            proxyFor,
          ),
        );
        assert.strictEqual(unserved.reason, "no-tailnet-proxy");
      }),
  );
});

describe("NativeChatTransport over real HTTP CONNECT proxy (no OS DNS)", () => {
  it.live(
    "routes all 4 hops + renewal + revocation strictly through CONNECT proxy with zero cookies and zero Origin on pairing",
    () => {
      const logs: Array<string> = [];
      const capture = Logger.map(Logger.formatJson, (line) => {
        logs.push(line);
      });
      return Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const upstream = yield* startUpstreamTlsServer([LAUNCHPAD_HOST, CHAT_HOST]);
        upstream.settings.nowMs = () => clock.currentTimeMillisUnsafe();
        const proxy = yield* startConnectProxy(upstream.port, "lazurio-app", "per-start-secret-42");

        const transport = yield* Effect.service(NativeChatTransport).pipe(
          Effect.provideService(
            NativeChatTransport,
            makeTransport({
              proxyFor: (host) => proxyForHost(TAILNETS, proxy.endpoint, host),
              tlsCa: upstream.ca,
            }),
          ),
        );

        const dpopKey = yield* generateDpopKeyPair();
        const pairingToken = Redacted.make("pairing-access-token-secret", {
          label: "nativeChatPairingToken",
        });

        // Hop 1: POST /.lazurio/native/chat/pairing
        const descriptor = yield* transport.pair(TARGET, pairingToken);
        assert.strictEqual(descriptor.environmentId, TARGET.environmentId);
        assert.strictEqual(descriptor.chatOrigin, TARGET.chatOrigin);

        // Hop 2: Bootstrap / DPoP exchange
        const grant = yield* transport.exchangeBootstrap(TARGET, descriptor, dpopKey);
        assert.strictEqual(grant.sessionId, "chat-session-gen-1");

        // Hop 3: WS ticket RPC
        const ticket = yield* transport.issueWebSocketTicket(TARGET, grant.accessToken, dpopKey);
        assert.strictEqual(Redacted.value(ticket.ticket), upstream.settings.wsTicketValue);

        // Hop 4: Chat WebSocket upgrade + frame exchange
        const ws = yield* transport.connectWebSocket(TARGET, ticket, dpopKey);
        assert.strictEqual(ws.redactedUrl, `wss://${CHAT_HOST}${DEFAULT_WS_PATH}`);
        assert.notInclude(ws.redactedUrl, upstream.settings.wsTicketValue);

        const firstReply = yield* ws.messages.pipe(Stream.runHead, Effect.forkChild);
        yield* ws.send('{"type":"subscribe","threadId":"thread-1"}');
        const reply = yield* Fiber.join(firstReply);
        assert.deepStrictEqual(
          reply,
          Option.some('echo:{"type":"subscribe","threadId":"thread-1"}'),
        );
        yield* ws.close(1000, "done");
        yield* ws.awaitClose;

        // DPoP renewal & explicit revocation also travel over CONNECT proxy.
        const renewed = yield* transport.renewAccessToken(
          TARGET,
          grant.refreshToken,
          grant.sessionId,
          dpopKey,
        );
        assert.strictEqual(renewed.sessionId, "chat-session-gen-1");
        yield* transport.revokeSession(TARGET, grant.sessionId, dpopKey, renewed.accessToken);

        // Verify proxy carried all 6 connections to the unresolvable .lazurio.io hosts.
        assert.deepStrictEqual(proxy.connectTargets, [
          `${LAUNCHPAD_HOST}:443`,
          `${CHAT_HOST}:443`,
          `${CHAT_HOST}:443`,
          `${CHAT_HOST}:443`,
          `${CHAT_HOST}:443`,
          `${CHAT_HOST}:443`,
        ]);

        // Verify zero Cookie on every hop and zero Origin on pairing/exchange/ticket/revoke.
        assert.strictEqual(upstream.requests.length, 6);
        for (const req of upstream.requests) {
          assert.isUndefined(req.cookie, `cookie must never be sent on ${req.url}`);
          assert.isUndefined(req.origin, `origin must never be sent on ${req.url}`);
        }
        assert.strictEqual(
          upstream.requests[0]?.authorization,
          `Bearer ${Redacted.value(pairingToken)}`,
        );
        // Verify DPoP header was sent on hops 2, 3, 4, renewal, revoke and htu has no query string.
        for (const req of upstream.requests.slice(1)) {
          assert.isDefined(req.dpop, `DPoP proof expected on ${req.url}`);
          const payloadPart = req.dpop?.split(".")[1] ?? "";
          const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as {
            htu: string;
          };
          assert.notInclude(payload.htu, "?");
          assert.notInclude(payload.htu, upstream.settings.wsTicketValue);
        }

        // Verify logs never contain WS ticket or pairing token.
        const logDump = logs.join("\n");
        assert.notInclude(logDump, upstream.settings.wsTicketValue);
        assert.notInclude(logDump, Redacted.value(pairingToken));
      }).pipe(
        Effect.scoped,
        Effect.provide(Logger.layer([capture])),
        Effect.provideService(References.MinimumLogLevel, "All"),
      );
    },
  );

  it.live("fails closed on missing proxy, wrong proxy auth (407), and proxy shutdown", () =>
    Effect.gen(function* () {
      const upstream = yield* startUpstreamTlsServer([LAUNCHPAD_HOST, CHAT_HOST]);
      const proxy = yield* startConnectProxy(upstream.port, "lazurio-app", "correct-password");
      const token = Redacted.make("pairing-secret");

      // 1. Missing proxy (proxyFor returns None) -> fails closed, zero upstream hits.
      const noProxyTransport = makeTransport({
        proxyFor: () => Option.none(),
        tlsCa: upstream.ca,
      });
      const noProxyError = yield* Effect.flip(noProxyTransport.pair(TARGET, token));
      assert.strictEqual(noProxyError.reason, "no-tailnet-proxy");
      assert.strictEqual(upstream.requests.length, 0);

      // 2. Wrong proxy Basic credentials (407) -> fails closed, zero fallback.
      const wrongCredsEndpoint = create(ProxyEndpointSchema, {
        host: proxy.endpoint.host,
        port: proxy.endpoint.port,
        username: "lazurio-app",
        password: "wrong-password",
      });
      const badAuthTransport = makeTransport({
        proxyFor: (host) => proxyForHost(TAILNETS, wrongCredsEndpoint, host),
        tlsCa: upstream.ca,
      });
      const authError = yield* Effect.flip(badAuthTransport.pair(TARGET, token));
      assert.strictEqual(authError.reason, "proxy-auth-failed");
      assert.strictEqual(authError.status, 407);
      assert.strictEqual(proxy.authFailures, 1);
      assert.strictEqual(upstream.requests.length, 0);

      // 3. Helper proxy shutdown -> fails closed with proxy-unavailable, zero direct fallback.
      yield* proxy.stop;
      const stoppedProxyTransport = makeTransport({
        proxyFor: (host) => proxyForHost(TAILNETS, proxy.endpoint, host),
        tlsCa: upstream.ca,
        requestTimeout: Duration.seconds(5),
      });
      const downError = yield* Effect.flip(stoppedProxyTransport.pair(TARGET, token));
      assert.strictEqual(downError.reason, "proxy-unavailable");
      assert.strictEqual(upstream.requests.length, 0);
    }).pipe(Effect.scoped),
  );

  it.live(
    "rejects 302 redirects on pairing, exchange, WS ticket, and WS upgrade without leaking wsTicket",
    () =>
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const upstream = yield* startUpstreamTlsServer([LAUNCHPAD_HOST, CHAT_HOST]);
        upstream.settings.nowMs = () => clock.currentTimeMillisUnsafe();
        const proxy = yield* startConnectProxy(upstream.port, "lazurio-app", "proxy-pass");
        const transport = yield* Effect.service(NativeChatTransport).pipe(
          Effect.provideService(
            NativeChatTransport,
            makeTransport({
              proxyFor: (host) => proxyForHost(TAILNETS, proxy.endpoint, host),
              tlsCa: upstream.ca,
            }),
          ),
        );
        const keyPair = yield* generateDpopKeyPair();
        const token = Redacted.make("pairing-secret");

        // 302 on pairing
        upstream.settings.redirectPath = PAIRING_PATH;
        const pairErr = yield* Effect.flip(transport.pair(TARGET, token));
        assert.strictEqual(pairErr.reason, "redirect-refused");
        assert.strictEqual(pairErr.status, 302);

        // 302 on bootstrap exchange
        upstream.settings.redirectPath = DEFAULT_EXCHANGE_PATH;
        const descriptor = yield* transport.pair(TARGET, token);
        const exchangeErr = yield* Effect.flip(
          transport.exchangeBootstrap(TARGET, descriptor, keyPair),
        );
        assert.strictEqual(exchangeErr.reason, "redirect-refused");
        assert.strictEqual(exchangeErr.status, 302);

        // 302 on WS ticket
        upstream.settings.redirectPath = WS_TICKET_PATH;
        const grant = yield* transport.exchangeBootstrap(TARGET, descriptor, keyPair);
        const ticketErr = yield* Effect.flip(
          transport.issueWebSocketTicket(TARGET, grant.accessToken, keyPair),
        );
        assert.strictEqual(ticketErr.reason, "redirect-refused");
        assert.strictEqual(ticketErr.status, 302);

        // 302 and 401 on WS upgrade must NEVER leak wsTicket in error message or url field.
        upstream.settings.redirectPath = DEFAULT_WS_PATH;
        const ticket = yield* transport.issueWebSocketTicket(TARGET, grant.accessToken, keyPair);
        const wsRedirectErr = yield* Effect.flip(
          transport.connectWebSocket(TARGET, ticket, keyPair),
        );
        assert.strictEqual(wsRedirectErr.reason, "redirect-refused");
        assert.notInclude(wsRedirectErr.message, upstream.settings.wsTicketValue);
        assert.notInclude(wsRedirectErr.url ?? "", upstream.settings.wsTicketValue);

        upstream.settings.redirectPath = undefined;
        upstream.settings.statusByPath[DEFAULT_WS_PATH] = 401;
        const wsAuthErr = yield* Effect.flip(transport.connectWebSocket(TARGET, ticket, keyPair));
        assert.strictEqual(wsAuthErr.reason, "websocket-upgrade-refused");
        assert.strictEqual(wsAuthErr.status, 401);
        assert.notInclude(wsAuthErr.message, upstream.settings.wsTicketValue);
        assert.notInclude(wsAuthErr.url ?? "", upstream.settings.wsTicketValue);
      }).pipe(Effect.scoped),
  );

  it.live("enforces TLS hostname verification and Environment binding on pairing response", () =>
    Effect.gen(function* () {
      // Server cert only lists a DIFFERENT hostname, signed by trusted test CA -> TLS hostname mismatch!
      const mismatchedUpstream = yield* startUpstreamTlsServer([
        "launchpad.wrong-env.example.lazurio.io",
      ]);
      const mismatchProxy = yield* startConnectProxy(
        mismatchedUpstream.port,
        "lazurio-app",
        "proxy-pass",
      );
      const mismatchTransport = makeTransport({
        proxyFor: (host) => proxyForHost(TAILNETS, mismatchProxy.endpoint, host),
        tlsCa: mismatchedUpstream.ca,
      });
      const tlsErr = yield* Effect.flip(
        mismatchTransport.pair(TARGET, Redacted.make("pairing-secret")),
      );
      assert.strictEqual(tlsErr.reason, "tls-failed");

      // Valid TLS cert, but Launchpad returns a pairing descriptor for a different Environment.
      const validUpstream = yield* startUpstreamTlsServer([LAUNCHPAD_HOST, CHAT_HOST]);
      const validProxy = yield* startConnectProxy(validUpstream.port, "lazurio-app", "proxy-pass");
      const validTransport = makeTransport({
        proxyFor: (host) => proxyForHost(TAILNETS, validProxy.endpoint, host),
        tlsCa: validUpstream.ca,
      });
      validUpstream.settings.overridePairingEnvId = "env-other-99";
      const bindErr = yield* Effect.flip(
        validTransport.pair(TARGET, Redacted.make("pairing-secret")),
      );
      assert.strictEqual(bindErr.reason, "environment-mismatch");
    }).pipe(Effect.scoped),
  );
});
