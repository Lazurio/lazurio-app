// @effect-diagnostics-next-line nodeBuiltinImport:off - SHA-1 for RFC 6455 Sec-WebSocket-Accept validation.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - HTTP/1.1 framing over an explicit CONNECT+TLS tunnel without global fetch.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import type { ProxyEndpoint } from "@lazurio/app-contracts/tailnet/v1";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

// Helper-backed tailnet transport for Native Chat: routes pairing, bootstrap/DPoP exchange,
// WS ticket RPC, and Chat WebSocket upgrade strictly through helpers/tailnet's loopback CONNECT
// proxy with TLS hostname verification ON, zero cookies, zero Origin on pairing, redirects
// refused, and zero direct-network or OS-DNS fallback.

export const PAIRING_PATH = "/.lazurio/native/chat/pairing";
export const DEFAULT_EXCHANGE_PATH = "/oauth/token";
export const WS_TICKET_PATH = "/api/auth/websocket-ticket/rpc";
export const SESSION_REVOKE_PATH = "/api/auth/sessions/revoke";
export const DEFAULT_WS_PATH = "/ws";

// Maximum allowed Chat session lifetime (8-hour Auth renewal-session ceiling + clock skew).
export const MAX_CHAT_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT = Duration.seconds(15);
const MAX_CONNECT_HEADER_BYTES = 16 * 1024;
const MAX_HTTP_BODY_BYTES = 1024 * 1024;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const ENVIRONMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const SAFE_PATH_PATTERN = /^\/[A-Za-z0-9._~/-]*$/u;

export const EnvironmentChatTargetSchema = Schema.Struct({
  environmentId: Schema.String,
  launchpadOrigin: Schema.String,
  chatOrigin: Schema.String,
});
export type EnvironmentChatTarget = typeof EnvironmentChatTargetSchema.Type;

interface ValidatedEnvironmentTarget {
  readonly environmentId: string;
  readonly launchpadOrigin: string;
  readonly launchpadHost: string;
  readonly chatOrigin: string;
  readonly chatHost: string;
}

export const PersistedDpopJwkSchema = Schema.Struct({
  kty: Schema.Literal("EC"),
  crv: Schema.Literal("P-256"),
  x: Schema.String,
  y: Schema.String,
  d: Schema.String,
});
export type PersistedDpopJwk = typeof PersistedDpopJwkSchema.Type;

const DpopPublicJwkSchema = Schema.Struct({
  kty: Schema.Literal("EC"),
  crv: Schema.Literal("P-256"),
  x: Schema.String,
  y: Schema.String,
});
type DpopPublicJwk = typeof DpopPublicJwkSchema.Type;

const DpopHeaderSchema = Schema.Struct({
  typ: Schema.Literal("dpop+jwt"),
  alg: Schema.Literal("ES256"),
  jwk: DpopPublicJwkSchema,
});
const encodeDpopHeader = Schema.encodeOption(Schema.fromJsonString(DpopHeaderSchema));

const DpopPayloadSchema = Schema.Struct({
  jti: Schema.String,
  htm: Schema.String,
  htu: Schema.String,
  iat: Schema.Number,
  ath: Schema.optional(Schema.String),
});
const encodeDpopPayload = Schema.encodeOption(Schema.fromJsonString(DpopPayloadSchema));

const DpopThumbprintInputSchema = Schema.Struct({
  crv: Schema.Literal("P-256"),
  kty: Schema.Literal("EC"),
  x: Schema.String,
  y: Schema.String,
});
const encodeThumbprintInput = Schema.encodeOption(Schema.fromJsonString(DpopThumbprintInputSchema));

const encodePersistedDpopJwk = Schema.encodeOption(Schema.fromJsonString(PersistedDpopJwkSchema));
const decodePersistedDpopJwk = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedDpopJwkSchema),
);

const PairingRequestBodySchema = Schema.Struct({
  environmentId: Schema.String,
  chatOrigin: Schema.String,
});
const encodePairingRequestBody = Schema.encodeOption(
  Schema.fromJsonString(PairingRequestBodySchema),
);

const PairingDescriptorResponseSchema = Schema.Struct({
  environmentId: Schema.String,
  chatOrigin: Schema.String,
  bootstrapCredential: Schema.String,
  exchangePath: Schema.optional(Schema.String),
  expiresInSeconds: Schema.Number,
});
const decodePairingDescriptorResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(PairingDescriptorResponseSchema),
);

const BootstrapExchangeRequestBodySchema = Schema.Struct({
  grantType: Schema.Literal("bootstrap"),
  environmentId: Schema.String,
  bootstrapCredential: Schema.String,
});
const encodeBootstrapExchangeBody = Schema.encodeOption(
  Schema.fromJsonString(BootstrapExchangeRequestBodySchema),
);

const RenewRequestBodySchema = Schema.Struct({
  grantType: Schema.Literal("refresh_token"),
  environmentId: Schema.String,
  sessionId: Schema.String,
  refreshToken: Schema.String,
});
const encodeRenewBody = Schema.encodeOption(Schema.fromJsonString(RenewRequestBodySchema));

const RevokeRequestBodySchema = Schema.Struct({
  environmentId: Schema.String,
  sessionId: Schema.String,
});
const encodeRevokeBody = Schema.encodeOption(Schema.fromJsonString(RevokeRequestBodySchema));

const DpopSessionResponseSchema = Schema.Struct({
  sessionId: Schema.String,
  accessToken: Schema.String,
  refreshToken: Schema.String,
  accessTokenExpiresInSeconds: Schema.Number,
  sessionExpiresAtMs: Schema.Number,
});
const decodeDpopSessionResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(DpopSessionResponseSchema),
);

const WsTicketRequestBodySchema = Schema.Struct({
  environmentId: Schema.String,
});
const encodeWsTicketRequestBody = Schema.encodeOption(
  Schema.fromJsonString(WsTicketRequestBodySchema),
);

const WsTicketResponseSchema = Schema.Struct({
  ticket: Schema.String,
  expiresInSeconds: Schema.Number,
  wsPath: Schema.optional(Schema.String),
});
const decodeWsTicketResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(WsTicketResponseSchema),
);

// Strips credentials, query strings and fragments so short-lived WS tickets or DPoP query
// parameters never appear in logs, errors or diagnostics.
export const redactUrl = (rawUrl: string): string => {
  const parsed = URL.parse(rawUrl);
  if (parsed !== null) {
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  }
  const withoutQueryOrFragment = rawUrl.split(/[?#]/u)[0] ?? "";
  return withoutQueryOrFragment.replace(/\/\/[^/@\s]+@/gu, "//");
};

const sanitizeDetail = (detail: string): string =>
  detail.replace(/(?:https?|wss?):\/\/[^\s"'<>]+/giu, (match) => redactUrl(match));

export class NativeChatTransportError extends Schema.TaggedError<NativeChatTransportError>()(
  "NativeChatTransportError",
  {
    reason: Schema.Literals([
      "invalid-target",
      "no-tailnet-proxy",
      "proxy-auth-failed",
      "proxy-connect-failed",
      "proxy-unavailable",
      "tls-failed",
      "redirect-refused",
      "http-status",
      "invalid-response",
      "environment-mismatch",
      "websocket-upgrade-refused",
      "websocket-closed",
      "websocket-protocol",
      "key-destroyed",
      "timeout",
    ]),
    url: Schema.optional(Schema.String),
    status: Schema.optional(Schema.Number),
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    const url = this.url === undefined ? "" : ` [${redactUrl(this.url)}]`;
    const detail = this.detail === undefined ? "" : `: ${sanitizeDetail(this.detail)}`;
    return `native chat transport: ${this.reason}${status}${url}${detail}`;
  }
}

export interface PairingDescriptor {
  readonly environmentId: string;
  readonly chatOrigin: string;
  readonly bootstrapCredential: Redacted.Redacted<string>;
  readonly exchangePath: string;
  readonly expiresInSeconds: number;
}

export interface DpopSessionGrant {
  readonly sessionId: string;
  readonly accessToken: Redacted.Redacted<string>;
  readonly refreshToken: Redacted.Redacted<string>;
  readonly accessTokenExpiresAtMs: number;
  readonly sessionExpiresAtMs: number;
}

export interface WebSocketTicket {
  readonly ticket: Redacted.Redacted<string>;
  readonly expiresInSeconds: number;
  readonly wsPath: string;
}

export interface NativeChatWebSocketClose {
  readonly code: number;
  readonly reason: string;
}

export interface NativeChatWebSocket {
  readonly redactedUrl: string;
  readonly send: (payload: string) => Effect.Effect<void, NativeChatTransportError>;
  readonly messages: Stream.Stream<string>;
  readonly close: (code?: number, reason?: string) => Effect.Effect<void>;
  readonly awaitClose: Effect.Effect<NativeChatWebSocketClose>;
}

interface DpopProofRequest {
  readonly method: string;
  readonly url: string;
  readonly nowMs: number;
  readonly accessToken?: Redacted.Redacted<string>;
}

export interface DpopKeyPair {
  readonly thumbprint: string;
  readonly publicJwk: DpopPublicJwk;
  readonly signProof: (
    request: DpopProofRequest,
  ) => Effect.Effect<string, NativeChatTransportError>;
  readonly exportPrivateJwk: () => Effect.Effect<PersistedDpopJwk, NativeChatTransportError>;
  readonly destroy: () => void;
  readonly isDestroyed: () => boolean;
}

const randomBase64Url = (byteLength: number): string =>
  Base64Url.encode(crypto.getRandomValues(new Uint8Array(byteLength)));

const sha256Base64Url = (text: string) =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).pipe(
    Effect.map((digest) => Base64Url.encode(new Uint8Array(digest))),
  );

const makeDpopKeyPairHandle = Effect.fn("NativeChatTransport.makeDpopKeyPairHandle")(function* (
  signingKey: CryptoKey,
  privateJwk: PersistedDpopJwk,
) {
  const publicJwk: DpopPublicJwk = {
    kty: privateJwk.kty,
    crv: privateJwk.crv,
    x: privateJwk.x,
    y: privateJwk.y,
  };
  const thumbprintJson = encodeThumbprintInput({
    crv: publicJwk.crv,
    kty: publicJwk.kty,
    x: publicJwk.x,
    y: publicJwk.y,
  });
  if (Option.isNone(thumbprintJson)) {
    return yield* new NativeChatTransportError({
      reason: "invalid-response",
      detail: "failed to encode DPoP JWK thumbprint",
    });
  }
  const thumbprint = yield* sha256Base64Url(thumbprintJson.value);
  const encodedPrivate = encodePersistedDpopJwk(privateJwk);
  if (Option.isNone(encodedPrivate)) {
    return yield* new NativeChatTransportError({
      reason: "invalid-response",
      detail: "failed to encode DPoP private key",
    });
  }
  // Keep raw private JWK bytes in a zeroable buffer so destroy() wipes the secret material.
  const privateBytes = new TextEncoder().encode(encodedPrivate.value);
  let activeKey: CryptoKey | undefined = signingKey;
  let destroyed = false;

  const signProof = Effect.fn("NativeChatTransport.signProof")(function* (
    request: DpopProofRequest,
  ) {
    if (destroyed || activeKey === undefined) {
      return yield* new NativeChatTransportError({ reason: "key-destroyed" });
    }
    const headerJson = encodeDpopHeader({ typ: "dpop+jwt", alg: "ES256", jwk: publicJwk });
    const ath =
      request.accessToken === undefined
        ? undefined
        : yield* sha256Base64Url(Redacted.value(request.accessToken));
    const payloadJson = encodeDpopPayload({
      jti: randomBase64Url(16),
      htm: request.method.toUpperCase(),
      htu: redactUrl(request.url),
      iat: Math.floor(request.nowMs / 1000),
      ...(ath === undefined ? {} : { ath }),
    });
    if (Option.isNone(headerJson) || Option.isNone(payloadJson)) {
      return yield* new NativeChatTransportError({
        reason: "invalid-response",
        detail: "failed to encode DPoP proof",
      });
    }
    const signingInput = `${Base64Url.encode(headerJson.value)}.${Base64Url.encode(payloadJson.value)}`;
    const key = activeKey;
    const signature = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          key,
          new TextEncoder().encode(signingInput),
        ),
      catch: () => new NativeChatTransportError({ reason: "key-destroyed" }),
    });
    return `${signingInput}.${Base64Url.encode(new Uint8Array(signature))}`;
  });

  const exportPrivateJwk = Effect.fn("NativeChatTransport.exportPrivateJwk")(function* () {
    if (destroyed) return yield* new NativeChatTransportError({ reason: "key-destroyed" });
    const decoded = decodePersistedDpopJwk(new TextDecoder().decode(privateBytes));
    if (Option.isNone(decoded)) {
      return yield* new NativeChatTransportError({ reason: "key-destroyed" });
    }
    return decoded.value;
  });

  return {
    thumbprint,
    publicJwk,
    signProof,
    exportPrivateJwk,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      activeKey = undefined;
      privateBytes.fill(0);
    },
    isDestroyed: () => destroyed,
  } satisfies DpopKeyPair;
});

export const generateDpopKeyPair = Effect.fn("NativeChatTransport.generateDpopKeyPair")(
  function* () {
    const generated = yield* Effect.tryPromise({
      try: async () => {
        const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
          "sign",
          "verify",
        ]);
        const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
        return { privateKey: pair.privateKey, jwk };
      },
      catch: () =>
        new NativeChatTransportError({
          reason: "invalid-response",
          detail: "failed to generate ES256 DPoP keypair",
        }),
    });
    if (
      generated.jwk.kty !== "EC" ||
      generated.jwk.crv !== "P-256" ||
      typeof generated.jwk.x !== "string" ||
      typeof generated.jwk.y !== "string" ||
      typeof generated.jwk.d !== "string"
    ) {
      return yield* new NativeChatTransportError({
        reason: "invalid-response",
        detail: "generated DPoP keypair has unexpected shape",
      });
    }
    return yield* makeDpopKeyPairHandle(generated.privateKey, {
      kty: "EC",
      crv: "P-256",
      x: generated.jwk.x,
      y: generated.jwk.y,
      d: generated.jwk.d,
    });
  },
);

export const importDpopKeyPair = Effect.fn("NativeChatTransport.importDpopKeyPair")(function* (
  jwk: PersistedDpopJwk,
) {
  const signingKey = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]),
    catch: () =>
      new NativeChatTransportError({
        reason: "invalid-response",
        detail: "failed to import persisted ES256 DPoP key",
      }),
  });
  return yield* makeDpopKeyPairHandle(signingKey, jwk);
});

// Validates an explicit HTTPS *.lazurio.io origin with no credentials, port, path, query or hash.
const parseLazurioOrigin = (
  origin: string,
): { readonly origin: string; readonly host: string } | undefined => {
  const url = URL.parse(origin);
  if (
    url === null ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.origin !== origin
  ) {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  if (host.endsWith(".") || !host.endsWith(".lazurio.io")) return undefined;
  const labels = host.split(".");
  if (labels.length < 4 || !labels.every((label) => DNS_LABEL_PATTERN.test(label))) {
    return undefined;
  }
  return { origin: `https://${host}`, host };
};

const isSafeRelativePath = (candidate: string): boolean =>
  SAFE_PATH_PATTERN.test(candidate) && !candidate.startsWith("//") && !candidate.includes("..");

// Authoritative Environment target validation: never templates t3code.<env> from an arbitrary
// host; requires explicit Launchpad and Chat HTTPS *.lazurio.io origins served by the active
// tailnet.
export const validateEnvironmentTarget = Effect.fn("NativeChatTransport.validateEnvironmentTarget")(
  function* (
    target: EnvironmentChatTarget,
    proxyFor: (host: string) => Option.Option<ProxyEndpoint>,
  ) {
    if (!ENVIRONMENT_ID_PATTERN.test(target.environmentId)) {
      return yield* new NativeChatTransportError({
        reason: "invalid-target",
        detail: "environmentId is not a valid identifier",
      });
    }
    const launchpad = parseLazurioOrigin(target.launchpadOrigin);
    if (launchpad === undefined || !launchpad.host.startsWith("launchpad.")) {
      return yield* new NativeChatTransportError({
        reason: "invalid-target",
        url: redactUrl(target.launchpadOrigin),
        detail: "launchpadOrigin must be an HTTPS launchpad.*.lazurio.io origin",
      });
    }
    const chat = parseLazurioOrigin(target.chatOrigin);
    if (chat === undefined || chat.host === launchpad.host) {
      return yield* new NativeChatTransportError({
        reason: "invalid-target",
        url: redactUrl(target.chatOrigin),
        detail:
          "chatOrigin must be an explicit HTTPS *.lazurio.io origin distinct from launchpadOrigin",
      });
    }
    if (Option.isNone(proxyFor(launchpad.host))) {
      return yield* new NativeChatTransportError({
        reason: "no-tailnet-proxy",
        url: launchpad.origin,
      });
    }
    if (Option.isNone(proxyFor(chat.host))) {
      return yield* new NativeChatTransportError({
        reason: "no-tailnet-proxy",
        url: chat.origin,
      });
    }
    return {
      environmentId: target.environmentId,
      launchpadOrigin: launchpad.origin,
      launchpadHost: launchpad.host,
      chatOrigin: chat.origin,
      chatHost: chat.host,
    } satisfies ValidatedEnvironmentTarget;
  },
);

const proxyAuthorizationHeader = (proxy: ProxyEndpoint): string =>
  `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`, "utf8").toString("base64")}`;

// Opens a raw TCP connection strictly to the loopback helper proxy and establishes an HTTP
// CONNECT tunnel to `<targetHost>:443` with per-start Basic credentials. Zero OS DNS for target.
const openConnectTunnel = (
  proxy: ProxyEndpoint,
  targetHost: string,
  targetPort: number,
  redactedUrl: string,
  timeout: Duration.Duration,
): Effect.Effect<NodeNet.Socket, NativeChatTransportError> =>
  Effect.callback<NodeNet.Socket, NativeChatTransportError>((resume) => {
    let settled = false;
    const socket = NodeNet.connect({ host: proxy.host, port: proxy.port });
    let headerBuffer: Buffer = Buffer.alloc(0);

    const fail = (error: NativeChatTransportError) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resume(Effect.fail(error));
    };

    const onError = (cause: Error) => {
      fail(
        new NativeChatTransportError({
          reason: "proxy-unavailable",
          url: redactedUrl,
          detail: cause.message,
        }),
      );
    };

    const onClose = () => {
      fail(
        new NativeChatTransportError({
          reason: "proxy-unavailable",
          url: redactedUrl,
          detail: "proxy closed before CONNECT completed",
        }),
      );
    };

    const onData = (chunk: Buffer) => {
      headerBuffer = Buffer.concat([headerBuffer, chunk]);
      const headerEnd = headerBuffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        if (headerBuffer.length > MAX_CONNECT_HEADER_BYTES) {
          fail(
            new NativeChatTransportError({
              reason: "proxy-connect-failed",
              url: redactedUrl,
              detail: "CONNECT response headers exceeded limit",
            }),
          );
        }
        return;
      }
      const headerText = headerBuffer.subarray(0, headerEnd).toString("latin1");
      const leftover = headerBuffer.subarray(headerEnd + 4);
      const statusLine = headerText.split("\r\n")[0] ?? "";
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/u.exec(statusLine);
      const statusCode = statusMatch === null ? 0 : Number(statusMatch[1]);
      if (statusCode === 407) {
        fail(
          new NativeChatTransportError({
            reason: "proxy-auth-failed",
            status: 407,
            url: redactedUrl,
          }),
        );
        return;
      }
      if (statusCode !== 200) {
        fail(
          new NativeChatTransportError({
            reason: "proxy-connect-failed",
            status: statusCode,
            url: redactedUrl,
          }),
        );
        return;
      }
      settled = true;
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      if (leftover.length > 0) socket.unshift(leftover);
      resume(Effect.succeed(socket));
    };

    socket.on("error", onError);
    socket.on("close", onClose);
    socket.on("data", onData);
    socket.once("connect", () => {
      const authority = `${targetHost}:${targetPort}`;
      const connectRequest = [
        `CONNECT ${authority} HTTP/1.1`,
        `Host: ${authority}`,
        `Proxy-Authorization: ${proxyAuthorizationHeader(proxy)}`,
        "Proxy-Connection: Keep-Alive",
        "",
        "",
      ].join("\r\n");
      socket.write(connectRequest);
    });

    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
      }
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        Effect.fail(
          new NativeChatTransportError({
            reason: "timeout",
            url: redactedUrl,
            detail: "proxy CONNECT timed out",
          }),
        ),
    }),
  );

// Upgrades a CONNECT-tunneled socket to TLS with strict hostname verification ON.
const upgradeTlsOverTunnel = (
  socket: NodeNet.Socket,
  targetHost: string,
  redactedUrl: string,
  tlsCa: string | ReadonlyArray<string> | undefined,
  timeout: Duration.Duration,
): Effect.Effect<NodeTls.TLSSocket, NativeChatTransportError> =>
  Effect.callback<NodeTls.TLSSocket, NativeChatTransportError>((resume) => {
    let settled = false;
    const tlsSocket = NodeTls.connect({
      socket,
      servername: targetHost,
      rejectUnauthorized: true,
      ...(tlsCa === undefined ? {} : { ca: typeof tlsCa === "string" ? tlsCa : [...tlsCa] }),
    });

    const fail = (detail: string) => {
      if (settled) return;
      settled = true;
      tlsSocket.destroy();
      resume(
        Effect.fail(
          new NativeChatTransportError({
            reason: "tls-failed",
            url: redactedUrl,
            detail,
          }),
        ),
      );
    };

    const onError = (cause: Error) => fail(cause.message);
    const onClose = () => fail("TLS connection closed during handshake");

    tlsSocket.once("error", onError);
    tlsSocket.once("close", onClose);
    tlsSocket.once("secureConnect", () => {
      if (!tlsSocket.authorized) {
        fail(String(tlsSocket.authorizationError ?? "TLS certificate unauthorized"));
        return;
      }
      settled = true;
      tlsSocket.off("error", onError);
      tlsSocket.off("close", onClose);
      resume(Effect.succeed(tlsSocket));
    });

    return Effect.sync(() => {
      if (!settled) {
        settled = true;
        tlsSocket.destroy();
      }
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => {
        socket.destroy();
        return Effect.fail(
          new NativeChatTransportError({
            reason: "timeout",
            url: redactedUrl,
            detail: "TLS handshake timed out",
          }),
        );
      },
    }),
  );

const openProxiedTlsSocket = Effect.fn("NativeChatTransport.openProxiedTlsSocket")(function* (
  proxyFor: (host: string) => Option.Option<ProxyEndpoint>,
  targetHost: string,
  redactedUrl: string,
  tlsCa: string | ReadonlyArray<string> | undefined,
  timeout: Duration.Duration,
) {
  const proxy = proxyFor(targetHost);
  if (Option.isNone(proxy)) {
    return yield* new NativeChatTransportError({
      reason: "no-tailnet-proxy",
      url: redactedUrl,
    });
  }
  const tunnel = yield* openConnectTunnel(proxy.value, targetHost, 443, redactedUrl, timeout);
  return yield* upgradeTlsOverTunnel(tunnel, targetHost, redactedUrl, tlsCa, timeout);
});

interface ProxiedHttpResponse {
  readonly status: number;
  readonly body: string;
}

const sanitizeOutgoingHeaders = (
  headers: Readonly<Record<string, string>>,
  forbidOrigin: boolean,
): Record<string, string> => {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === "cookie") continue;
    if (forbidOrigin && lower === "origin") continue;
    cleaned[key] = value;
  }
  return cleaned;
};

const oneShotAgent = (tlsSocket: NodeTls.TLSSocket): NodeHttp.Agent => {
  const agent = new NodeHttp.Agent({ keepAlive: false, maxSockets: 1 });
  agent.createConnection = () => tlsSocket;
  return agent;
};

const requestOverProxiedTls = Effect.fn("NativeChatTransport.requestOverProxiedTls")(
  function* (options: {
    readonly proxyFor: (host: string) => Option.Option<ProxyEndpoint>;
    readonly host: string;
    readonly path: string;
    readonly method: "POST" | "GET";
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly forbidOrigin: boolean;
    readonly tlsCa: string | ReadonlyArray<string> | undefined;
    readonly timeout: Duration.Duration;
  }) {
    const redactedUrl = redactUrl(`https://${options.host}${options.path}`);
    const tlsSocket = yield* openProxiedTlsSocket(
      options.proxyFor,
      options.host,
      redactedUrl,
      options.tlsCa,
      options.timeout,
    );
    const sanitizedHeaders = sanitizeOutgoingHeaders(options.headers, options.forbidOrigin);
    const bodyBytes = options.body === undefined ? undefined : Buffer.from(options.body, "utf8");
    const requestHeaders: Record<string, string> = {
      Host: options.host,
      Accept: "application/json",
      Connection: "close",
      ...sanitizedHeaders,
      ...(bodyBytes === undefined ? {} : { "Content-Length": String(bodyBytes.length) }),
    };

    return yield* Effect.callback<ProxiedHttpResponse, NativeChatTransportError>((resume) => {
      let settled = false;
      const finish = (outcome: Effect.Effect<ProxiedHttpResponse, NativeChatTransportError>) => {
        if (settled) return;
        settled = true;
        tlsSocket.destroy();
        resume(outcome);
      };

      const request = NodeHttp.request(
        {
          host: options.host,
          port: 443,
          method: options.method,
          path: options.path,
          headers: requestHeaders,
          agent: oneShotAgent(tlsSocket),
        },
        (response) => {
          const status = response.statusCode ?? 0;
          // Redirects are a hard protocol error and are never followed.
          if (status >= 300 && status < 400) {
            response.resume();
            finish(
              Effect.fail(
                new NativeChatTransportError({
                  reason: "redirect-refused",
                  status,
                  url: redactedUrl,
                }),
              ),
            );
            return;
          }
          const chunks: Array<Buffer> = [];
          let totalBytes = 0;
          response.on("data", (chunk: Buffer) => {
            totalBytes += chunk.length;
            if (totalBytes > MAX_HTTP_BODY_BYTES) {
              response.destroy();
              finish(
                Effect.fail(
                  new NativeChatTransportError({
                    reason: "invalid-response",
                    status,
                    url: redactedUrl,
                    detail: "response body exceeded limit",
                  }),
                ),
              );
              return;
            }
            chunks.push(chunk);
          });
          response.on("end", () => {
            finish(
              Effect.succeed({
                status,
                body: Buffer.concat(chunks).toString("utf8"),
              }),
            );
          });
          response.on("error", (cause: Error) => {
            finish(
              Effect.fail(
                new NativeChatTransportError({
                  reason: "proxy-unavailable",
                  url: redactedUrl,
                  detail: cause.message,
                }),
              ),
            );
          });
        },
      );

      request.on("error", (cause: Error) => {
        finish(
          Effect.fail(
            new NativeChatTransportError({
              reason: "proxy-unavailable",
              url: redactedUrl,
              detail: cause.message,
            }),
          ),
        );
      });

      if (bodyBytes !== undefined) request.write(bodyBytes);
      request.end();

      return Effect.sync(() => {
        if (!settled) {
          settled = true;
          request.destroy();
          tlsSocket.destroy();
        }
      });
    }).pipe(
      Effect.timeoutOrElse({
        duration: options.timeout,
        orElse: () => {
          tlsSocket.destroy();
          return Effect.fail(
            new NativeChatTransportError({
              reason: "timeout",
              url: redactedUrl,
              detail: "HTTP request timed out",
            }),
          );
        },
      }),
    );
  },
);

// RFC 6455 masked client frame encoder.
const encodeClientFrame = (opcode: number, payload: Uint8Array): Buffer => {
  const mask = crypto.getRandomValues(new Uint8Array(4));
  const length = payload.length;
  let headerLength = 2;
  if (length >= 126 && length <= 0xffff) headerLength += 2;
  else if (length > 0xffff) headerLength += 8;
  const frame = Buffer.alloc(headerLength + 4 + length);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (length < 126) {
    frame[1] = 0x80 | length;
  } else if (length <= 0xffff) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(length, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(length), 2);
  }
  frame.set(mask, headerLength);
  const payloadOffset = headerLength + 4;
  for (let index = 0; index < length; index += 1) {
    frame[payloadOffset + index] = (payload[index] ?? 0) ^ (mask[index % 4] ?? 0);
  }
  return frame;
};

const encodeClosePayload = (code: number, reason: string): Uint8Array => {
  const reasonBytes = Buffer.from(reason, "utf8");
  const payload = Buffer.alloc(2 + reasonBytes.length);
  payload.writeUInt16BE(code, 0);
  reasonBytes.copy(payload, 2);
  return payload;
};

const parseClosePayload = (payload: Buffer): NativeChatWebSocketClose => {
  if (payload.length < 2) return { code: 1005, reason: "" };
  return {
    code: payload.readUInt16BE(0),
    reason: payload.subarray(2).toString("utf8"),
  };
};

// Opens a Chat WebSocket strictly through the helper CONNECT+TLS tunnel.
const openProxiedWebSocket = Effect.fn("NativeChatTransport.openProxiedWebSocket")(
  function* (options: {
    readonly proxyFor: (host: string) => Option.Option<ProxyEndpoint>;
    readonly host: string;
    readonly pathWithQuery: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly tlsCa: string | ReadonlyArray<string> | undefined;
    readonly timeout: Duration.Duration;
  }) {
    const redactedUrl = redactUrl(`wss://${options.host}${options.pathWithQuery}`);
    const tlsSocket = yield* openProxiedTlsSocket(
      options.proxyFor,
      options.host,
      redactedUrl,
      options.tlsCa,
      options.timeout,
    );
    const wsKey = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
    const expectedAccept = NodeCrypto.createHash("sha1")
      .update(`${wsKey}${WS_GUID}`)
      .digest("base64");

    const upgraded = yield* Effect.callback<
      { readonly socket: NodeNet.Socket; readonly head: Buffer },
      NativeChatTransportError
    >((resume) => {
      let settled = false;
      const fail = (error: NativeChatTransportError) => {
        if (settled) return;
        settled = true;
        tlsSocket.destroy();
        resume(Effect.fail(error));
      };

      const request = NodeHttp.request({
        host: options.host,
        port: 443,
        method: "GET",
        path: options.pathWithQuery,
        agent: oneShotAgent(tlsSocket),
        headers: {
          Host: options.host,
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Key": wsKey,
          "Sec-WebSocket-Version": "13",
          ...sanitizeOutgoingHeaders(options.headers, false),
        },
      });

      request.on("upgrade", (response, socket, head) => {
        if (response.statusCode !== 101) {
          socket.destroy();
          fail(
            new NativeChatTransportError({
              reason: "websocket-upgrade-refused",
              status: response.statusCode ?? 0,
              url: redactedUrl,
            }),
          );
          return;
        }
        const accept = response.headers["sec-websocket-accept"];
        if (accept !== expectedAccept) {
          socket.destroy();
          fail(
            new NativeChatTransportError({
              reason: "websocket-protocol",
              url: redactedUrl,
              detail: "invalid Sec-WebSocket-Accept header",
            }),
          );
          return;
        }
        settled = true;
        resume(Effect.succeed({ socket, head }));
      });

      request.on("response", (response) => {
        const status = response.statusCode ?? 0;
        response.resume();
        if (status >= 300 && status < 400) {
          fail(
            new NativeChatTransportError({
              reason: "redirect-refused",
              status,
              url: redactedUrl,
            }),
          );
          return;
        }
        fail(
          new NativeChatTransportError({
            reason: "websocket-upgrade-refused",
            status,
            url: redactedUrl,
          }),
        );
      });

      request.on("error", (cause: Error) => {
        fail(
          new NativeChatTransportError({
            reason: "proxy-unavailable",
            url: redactedUrl,
            detail: cause.message,
          }),
        );
      });

      request.end();

      return Effect.sync(() => {
        if (!settled) {
          settled = true;
          request.destroy();
          tlsSocket.destroy();
        }
      });
    }).pipe(
      Effect.timeoutOrElse({
        duration: options.timeout,
        orElse: () => {
          tlsSocket.destroy();
          return Effect.fail(
            new NativeChatTransportError({
              reason: "timeout",
              url: redactedUrl,
              detail: "WebSocket upgrade timed out",
            }),
          );
        },
      }),
    );

    const inbox = yield* Queue.unbounded<string, Cause.Done>();
    const closedDeferred = yield* Deferred.make<NativeChatWebSocketClose>();
    const socket = upgraded.socket;
    let closed = false;
    let closeSent = false;
    let buffer: Buffer = upgraded.head.length > 0 ? Buffer.from(upgraded.head) : Buffer.alloc(0);
    let fragmentedChunks: Array<Buffer> = [];
    let fragmentedOpcode: number | undefined;

    const finalizeClose = (info: NativeChatWebSocketClose) => {
      if (closed) return;
      closed = true;
      Deferred.doneUnsafe(closedDeferred, Effect.succeed(info));
      Queue.endUnsafe(inbox);
      if (!socket.destroyed) socket.destroy();
    };

    const processBuffer = () => {
      while (buffer.length >= 2) {
        if (closed) return;
        const first = buffer[0] ?? 0;
        const second = buffer[1] ?? 0;
        const fin = (first & 0x80) !== 0;
        const opcode = first & 0x0f;
        const masked = (second & 0x80) !== 0;
        if (masked) {
          finalizeClose({ code: 1002, reason: "protocol error: masked server frame" });
          return;
        }
        let length = second & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          const bigLength = buffer.readBigUInt64BE(2);
          if (bigLength > BigInt(MAX_HTTP_BODY_BYTES)) {
            finalizeClose({ code: 1009, reason: "frame too large" });
            return;
          }
          length = Number(bigLength);
          offset = 10;
        }
        if (buffer.length < offset + length) return;
        const payload = buffer.subarray(offset, offset + length);
        buffer = buffer.subarray(offset + length);

        if (opcode === 0x8) {
          const info = parseClosePayload(payload);
          if (!closeSent && !socket.destroyed) {
            closeSent = true;
            socket.write(encodeClientFrame(0x8, encodeClosePayload(info.code, "")));
          }
          finalizeClose(info);
          return;
        }
        if (opcode === 0x9) {
          if (!socket.destroyed) socket.write(encodeClientFrame(0xa, payload));
          continue;
        }
        if (opcode === 0xa) continue;
        if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            if (opcode === 0x1) Queue.offerUnsafe(inbox, payload.toString("utf8"));
          } else {
            fragmentedOpcode = opcode;
            fragmentedChunks = [Buffer.from(payload)];
          }
          continue;
        }
        if (opcode === 0x0 && fragmentedOpcode !== undefined) {
          fragmentedChunks.push(Buffer.from(payload));
          if (fin) {
            const assembled = Buffer.concat(fragmentedChunks);
            const messageOpcode = fragmentedOpcode;
            fragmentedOpcode = undefined;
            fragmentedChunks = [];
            if (messageOpcode === 0x1) Queue.offerUnsafe(inbox, assembled.toString("utf8"));
          }
        }
      }
    };

    socket.on("data", (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      processBuffer();
    });
    socket.on("close", () => finalizeClose({ code: 1006, reason: "connection closed" }));
    socket.on("error", () => finalizeClose({ code: 1006, reason: "socket error" }));
    if (buffer.length > 0) processBuffer();

    const send = Effect.fn("NativeChatTransport.wsSend")(function* (payload: string) {
      if (closed || socket.destroyed) {
        return yield* new NativeChatTransportError({
          reason: "websocket-closed",
          url: redactedUrl,
        });
      }
      const frame = encodeClientFrame(0x1, Buffer.from(payload, "utf8"));
      yield* Effect.callback<void, NativeChatTransportError>((resume) => {
        socket.write(frame, (cause) => {
          if (cause !== undefined && cause !== null) {
            resume(
              Effect.fail(
                new NativeChatTransportError({
                  reason: "websocket-closed",
                  url: redactedUrl,
                  detail: cause.message,
                }),
              ),
            );
            return;
          }
          resume(Effect.void);
        });
      });
    });

    const close = (code = 1000, reason = "") =>
      Effect.sync(() => {
        if (closed) return;
        if (!closeSent && !socket.destroyed) {
          closeSent = true;
          socket.write(encodeClientFrame(0x8, encodeClosePayload(code, reason)));
        }
        finalizeClose({ code, reason });
      });

    return {
      redactedUrl,
      send,
      messages: Stream.fromQueue(inbox),
      close,
      awaitClose: Deferred.await(closedDeferred),
    } satisfies NativeChatWebSocket;
  },
);

const validateDpopGrant = Effect.fn("NativeChatTransport.validateDpopGrant")(function* (
  body: string,
  nowMs: number,
  redactedUrl: string,
) {
  const decoded = decodeDpopSessionResponse(body);
  if (Option.isNone(decoded)) {
    return yield* new NativeChatTransportError({
      reason: "invalid-response",
      url: redactedUrl,
      detail: "DPoP session response failed schema validation",
    });
  }
  const grant = decoded.value;
  if (
    grant.sessionId.trim() === "" ||
    grant.accessToken.trim() === "" ||
    grant.refreshToken.trim() === "" ||
    !(grant.accessTokenExpiresInSeconds > 0) ||
    !Number.isFinite(grant.sessionExpiresAtMs) ||
    grant.sessionExpiresAtMs <= nowMs ||
    grant.sessionExpiresAtMs - nowMs > MAX_CHAT_SESSION_TTL_MS + CLOCK_SKEW_MS
  ) {
    return yield* new NativeChatTransportError({
      reason: "invalid-response",
      url: redactedUrl,
      detail: "DPoP session grant has unbounded or invalid expiry",
    });
  }
  const accessTokenExpiresAtMs = Math.min(
    nowMs + Math.floor(grant.accessTokenExpiresInSeconds * 1000),
    grant.sessionExpiresAtMs,
  );
  return {
    sessionId: grant.sessionId,
    accessToken: Redacted.make(grant.accessToken, { label: "chatAccessToken" }),
    refreshToken: Redacted.make(grant.refreshToken, { label: "chatRefreshToken" }),
    accessTokenExpiresAtMs,
    sessionExpiresAtMs: grant.sessionExpiresAtMs,
  } satisfies DpopSessionGrant;
});

export interface NativeChatTransportOptions {
  // Resolves the active tailnet helper's proxy endpoint for a host (Tailnet.Tailnets.proxyFor).
  readonly proxyFor: (host: string) => Option.Option<ProxyEndpoint>;
  // Hermetic TLS tests only: trusted test CA PEM. TLS verification stays strictly enabled.
  readonly tlsCa?: string | ReadonlyArray<string>;
  readonly requestTimeout?: Duration.Input;
  readonly nowMs?: Effect.Effect<number>;
}

export interface NativeChatTransportShape {
  readonly pair: (
    target: EnvironmentChatTarget,
    pairingToken: Redacted.Redacted<string>,
  ) => Effect.Effect<PairingDescriptor, NativeChatTransportError>;
  readonly exchangeBootstrap: (
    target: EnvironmentChatTarget,
    descriptor: PairingDescriptor,
    dpopKeyPair: DpopKeyPair,
  ) => Effect.Effect<DpopSessionGrant, NativeChatTransportError>;
  readonly renewAccessToken: (
    target: EnvironmentChatTarget,
    refreshToken: Redacted.Redacted<string>,
    sessionId: string,
    dpopKeyPair: DpopKeyPair,
  ) => Effect.Effect<DpopSessionGrant, NativeChatTransportError>;
  readonly revokeSession: (
    target: EnvironmentChatTarget,
    sessionId: string,
    dpopKeyPair: DpopKeyPair,
    accessToken: Redacted.Redacted<string>,
  ) => Effect.Effect<void, NativeChatTransportError>;
  readonly issueWebSocketTicket: (
    target: EnvironmentChatTarget,
    accessToken: Redacted.Redacted<string>,
    dpopKeyPair: DpopKeyPair,
  ) => Effect.Effect<WebSocketTicket, NativeChatTransportError>;
  readonly connectWebSocket: (
    target: EnvironmentChatTarget,
    ticket: WebSocketTicket,
    dpopKeyPair: DpopKeyPair,
  ) => Effect.Effect<NativeChatWebSocket, NativeChatTransportError>;
}

export class NativeChatTransport extends Context.Service<
  NativeChatTransport,
  NativeChatTransportShape
>()("@lazurio/app-desktop/main/NativeChatTransport") {}

export const makeTransport = (options: NativeChatTransportOptions): NativeChatTransportShape => {
  const timeout = Duration.fromInputUnsafe(options.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT);
  const nowMs = options.nowMs ?? Clock.currentTimeMillis;

  return {
    pair: Effect.fn("NativeChatTransport.pair")(function* (
      target: EnvironmentChatTarget,
      pairingToken: Redacted.Redacted<string>,
    ) {
      const validated = yield* validateEnvironmentTarget(target, options.proxyFor);
      const url = `${validated.launchpadOrigin}${PAIRING_PATH}`;
      const body = encodePairingRequestBody({
        environmentId: validated.environmentId,
        chatOrigin: validated.chatOrigin,
      });
      if (Option.isNone(body)) {
        return yield* new NativeChatTransportError({
          reason: "invalid-target",
          url,
        });
      }
      const response = yield* requestOverProxiedTls({
        proxyFor: options.proxyFor,
        host: validated.launchpadHost,
        path: PAIRING_PATH,
        method: "POST",
        headers: {
          Authorization: `Bearer ${Redacted.value(pairingToken)}`,
          "Content-Type": "application/json",
        },
        body: body.value,
        forbidOrigin: true,
        tlsCa: options.tlsCa,
        timeout,
      });
      if (response.status !== 200) {
        return yield* new NativeChatTransportError({
          reason: "http-status",
          status: response.status,
          url,
        });
      }
      const descriptor = decodePairingDescriptorResponse(response.body);
      if (Option.isNone(descriptor)) {
        return yield* new NativeChatTransportError({
          reason: "invalid-response",
          url,
          detail: "pairing response failed schema validation",
        });
      }
      const value = descriptor.value;
      if (
        value.environmentId !== validated.environmentId ||
        value.chatOrigin !== validated.chatOrigin
      ) {
        return yield* new NativeChatTransportError({
          reason: "environment-mismatch",
          url,
          detail: "pairing descriptor does not match requested Environment binding",
        });
      }
      const exchangePath = value.exchangePath ?? DEFAULT_EXCHANGE_PATH;
      if (
        value.bootstrapCredential.trim() === "" ||
        !(value.expiresInSeconds > 0) ||
        !isSafeRelativePath(exchangePath)
      ) {
        return yield* new NativeChatTransportError({
          reason: "invalid-response",
          url,
          detail: "pairing descriptor has invalid bootstrap credential or exchange path",
        });
      }
      return {
        environmentId: value.environmentId,
        chatOrigin: value.chatOrigin,
        bootstrapCredential: Redacted.make(value.bootstrapCredential, {
          label: "bootstrapCredential",
        }),
        exchangePath,
        expiresInSeconds: value.expiresInSeconds,
      } satisfies PairingDescriptor;
    }),

    exchangeBootstrap: Effect.fn("NativeChatTransport.exchangeBootstrap")(function* (
      target: EnvironmentChatTarget,
      descriptor: PairingDescriptor,
      dpopKeyPair: DpopKeyPair,
    ) {
      const validated = yield* validateEnvironmentTarget(target, options.proxyFor);
      if (
        descriptor.environmentId !== validated.environmentId ||
        descriptor.chatOrigin !== validated.chatOrigin ||
        !isSafeRelativePath(descriptor.exchangePath)
      ) {
        return yield* new NativeChatTransportError({
          reason: "environment-mismatch",
          url: validated.chatOrigin,
        });
      }
      const url = `${validated.chatOrigin}${descriptor.exchangePath}`;
      const currentMs = yield* nowMs;
      const dpopProof = yield* dpopKeyPair.signProof({
        method: "POST",
        url,
        nowMs: currentMs,
      });
      const body = encodeBootstrapExchangeBody({
        grantType: "bootstrap",
        environmentId: validated.environmentId,
        bootstrapCredential: Redacted.value(descriptor.bootstrapCredential),
      });
      if (Option.isNone(body)) {
        return yield* new NativeChatTransportError({ reason: "invalid-target", url });
      }
      const response = yield* requestOverProxiedTls({
        proxyFor: options.proxyFor,
        host: validated.chatHost,
        path: descriptor.exchangePath,
        method: "POST",
        headers: {
          DPoP: dpopProof,
          "Content-Type": "application/json",
        },
        body: body.value,
        forbidOrigin: true,
        tlsCa: options.tlsCa,
        timeout,
      });
      if (response.status !== 200) {
        return yield* new NativeChatTransportError({
          reason: "http-status",
          status: response.status,
          url,
        });
      }
      return yield* validateDpopGrant(response.body, yield* nowMs, url);
    }),

    renewAccessToken: Effect.fn("NativeChatTransport.renewAccessToken")(function* (
      target: EnvironmentChatTarget,
      refreshToken: Redacted.Redacted<string>,
      sessionId: string,
      dpopKeyPair: DpopKeyPair,
    ) {
      const validated = yield* validateEnvironmentTarget(target, options.proxyFor);
      const url = `${validated.chatOrigin}${DEFAULT_EXCHANGE_PATH}`;
      const currentMs = yield* nowMs;
      const dpopProof = yield* dpopKeyPair.signProof({
        method: "POST",
        url,
        nowMs: currentMs,
      });
      const body = encodeRenewBody({
        grantType: "refresh_token",
        environmentId: validated.environmentId,
        sessionId,
        refreshToken: Redacted.value(refreshToken),
      });
      if (Option.isNone(body)) {
        return yield* new NativeChatTransportError({ reason: "invalid-target", url });
      }
      const response = yield* requestOverProxiedTls({
        proxyFor: options.proxyFor,
        host: validated.chatHost,
        path: DEFAULT_EXCHANGE_PATH,
        method: "POST",
        headers: {
          DPoP: dpopProof,
          "Content-Type": "application/json",
        },
        body: body.value,
        forbidOrigin: true,
        tlsCa: options.tlsCa,
        timeout,
      });
      if (response.status !== 200) {
        return yield* new NativeChatTransportError({
          reason: "http-status",
          status: response.status,
          url,
        });
      }
      return yield* validateDpopGrant(response.body, yield* nowMs, url);
    }),

    revokeSession: Effect.fn("NativeChatTransport.revokeSession")(function* (
      target: EnvironmentChatTarget,
      sessionId: string,
      dpopKeyPair: DpopKeyPair,
      accessToken: Redacted.Redacted<string>,
    ) {
      const validated = yield* validateEnvironmentTarget(target, options.proxyFor);
      const url = `${validated.chatOrigin}${SESSION_REVOKE_PATH}`;
      const currentMs = yield* nowMs;
      const dpopProof = yield* dpopKeyPair.signProof({
        method: "POST",
        url,
        nowMs: currentMs,
        accessToken,
      });
      const body = encodeRevokeBody({
        environmentId: validated.environmentId,
        sessionId,
      });
      if (Option.isNone(body)) {
        return yield* new NativeChatTransportError({ reason: "invalid-target", url });
      }
      const response = yield* requestOverProxiedTls({
        proxyFor: options.proxyFor,
        host: validated.chatHost,
        path: SESSION_REVOKE_PATH,
        method: "POST",
        headers: {
          Authorization: `DPoP ${Redacted.value(accessToken)}`,
          DPoP: dpopProof,
          "Content-Type": "application/json",
        },
        body: body.value,
        forbidOrigin: true,
        tlsCa: options.tlsCa,
        timeout,
      });
      if (response.status !== 200 && response.status !== 204 && response.status !== 404) {
        return yield* new NativeChatTransportError({
          reason: "http-status",
          status: response.status,
          url,
        });
      }
    }),

    issueWebSocketTicket: Effect.fn("NativeChatTransport.issueWebSocketTicket")(function* (
      target: EnvironmentChatTarget,
      accessToken: Redacted.Redacted<string>,
      dpopKeyPair: DpopKeyPair,
    ) {
      const validated = yield* validateEnvironmentTarget(target, options.proxyFor);
      const url = `${validated.chatOrigin}${WS_TICKET_PATH}`;
      const currentMs = yield* nowMs;
      const dpopProof = yield* dpopKeyPair.signProof({
        method: "POST",
        url,
        nowMs: currentMs,
        accessToken,
      });
      const body = encodeWsTicketRequestBody({ environmentId: validated.environmentId });
      if (Option.isNone(body)) {
        return yield* new NativeChatTransportError({ reason: "invalid-target", url });
      }
      const response = yield* requestOverProxiedTls({
        proxyFor: options.proxyFor,
        host: validated.chatHost,
        path: WS_TICKET_PATH,
        method: "POST",
        headers: {
          Authorization: `DPoP ${Redacted.value(accessToken)}`,
          DPoP: dpopProof,
          "Content-Type": "application/json",
        },
        body: body.value,
        forbidOrigin: true,
        tlsCa: options.tlsCa,
        timeout,
      });
      if (response.status !== 200) {
        return yield* new NativeChatTransportError({
          reason: "http-status",
          status: response.status,
          url,
        });
      }
      const decoded = decodeWsTicketResponse(response.body);
      if (Option.isNone(decoded)) {
        return yield* new NativeChatTransportError({
          reason: "invalid-response",
          url,
          detail: "WebSocket ticket response failed schema validation",
        });
      }
      const wsPath = decoded.value.wsPath ?? DEFAULT_WS_PATH;
      if (
        decoded.value.ticket.trim() === "" ||
        !(decoded.value.expiresInSeconds > 0) ||
        !isSafeRelativePath(wsPath)
      ) {
        return yield* new NativeChatTransportError({
          reason: "invalid-response",
          url,
          detail: "WebSocket ticket or path is invalid",
        });
      }
      return {
        ticket: Redacted.make(decoded.value.ticket, { label: "wsTicket" }),
        expiresInSeconds: decoded.value.expiresInSeconds,
        wsPath,
      } satisfies WebSocketTicket;
    }),

    connectWebSocket: Effect.fn("NativeChatTransport.connectWebSocket")(function* (
      target: EnvironmentChatTarget,
      ticket: WebSocketTicket,
      dpopKeyPair: DpopKeyPair,
    ) {
      const validated = yield* validateEnvironmentTarget(target, options.proxyFor);
      if (!isSafeRelativePath(ticket.wsPath)) {
        return yield* new NativeChatTransportError({
          reason: "invalid-target",
          url: validated.chatOrigin,
        });
      }
      const htu = `${validated.chatOrigin}${ticket.wsPath}`;
      const dpopProof = yield* dpopKeyPair.signProof({
        method: "GET",
        url: htu,
        nowMs: yield* nowMs,
      });
      const query = new URLSearchParams({ wsTicket: Redacted.value(ticket.ticket) });
      const pathWithQuery = `${ticket.wsPath}?${query.toString()}`;
      return yield* openProxiedWebSocket({
        proxyFor: options.proxyFor,
        host: validated.chatHost,
        pathWithQuery,
        headers: {
          DPoP: dpopProof,
        },
        tlsCa: options.tlsCa,
        timeout,
      });
    }),
  };
};
