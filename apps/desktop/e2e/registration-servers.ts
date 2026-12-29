// End-to-end tests only: a stand-in Lazurio Auth and a stand-in control server for the app's own
// registration of its device (docs/adr/0011). Auth signs the app in, answers the list of networks
// with its switch, hands the session over as cookies and signs a control server's question in only
// with them, as Keycloak 26.7.3 does. The control server answers the registration's addresses as
// Headscale 0.29.9 does, its confirmation's cookie included.
// @effect-diagnostics-next-line nodeBuiltinImport:off - The stand-ins' random codes.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTP server plays Lazurio Auth.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A plain HTTPS server plays Headscale.
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";

import type { Certificate } from "./certificate.ts";

const HANDOVER_SCOPE = "lazurio-session-handover";
const REALM = "/realms/workspace";

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

const readBody = (request: NodeHttp.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });

const listen = async (server: NodeNet.Server, host: string): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  return address.port;
};

const close = async (server: NodeHttp.Server | NodeHttps.Server): Promise<void> => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
};

export interface NetworkOfAuth {
  readonly tailnet: string;
  readonly controlUrl: string;
}

export interface StandInAuth {
  readonly issuer: string;
  // The next answers of the list of networks; `switch` is the field `appRegistration`, absent as in
  // Lazurio Auth while it is off.
  readonly directory: {
    networks: ReadonlyArray<NetworkOfAuth>;
    personalNetworks: ReadonlyArray<NetworkOfAuth>;
    switch: unknown;
  };
  // What a control server learns of the person by a code it got.
  readonly codes: Map<string, { readonly nonce: string; readonly clientId: string }>;
  readonly requests: Array<string>;
  // Every token and cookie value it gave out: none may show up in a log or a file.
  readonly secrets: Array<string>;
  // Answers beside its own, such as the endpoints a real Headscale needs.
  other: (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    body: string,
  ) => boolean;
  readonly close: () => Promise<void>;
}

export const startAuth = async (): Promise<StandInAuth> => {
  const nonces = new Map<string, string>();
  const directory: StandInAuth["directory"] = {
    networks: [],
    personalNetworks: [],
    switch: undefined,
  };
  const codes: StandInAuth["codes"] = new Map();
  const requests: Array<string> = [];
  const secrets: Array<string> = [];
  const secret = (name: string): string => {
    const value = `${name}-${NodeCrypto.randomBytes(12).toString("hex")}`;
    secrets.push(value);
    return value;
  };
  let session = "";
  let issuer = "";
  let granted = "";
  const token = (audience: string, claims: Record<string, unknown>) =>
    [
      segment({ alg: "none", typ: "JWT" }),
      segment({
        iss: issuer,
        aud: audience,
        azp: "lazurio-app",
        sub: "e2e-person",
        name: "Alice Example",
        iat: 1_600_000_000,
        exp: 4_102_444_800,
        ...claims,
      }),
      "",
    ].join(".");
  const json = (response: NodeHttp.ServerResponse, status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(body));
  };
  const serve = (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    body: string,
  ) => {
    const url = new URL(request.url ?? "/", issuer);
    const path = url.pathname.replace(REALM, "");
    requests.push(`${request.method} ${path}`);
    if (auth.other(request, response, body)) return;
    switch (`${request.method} ${path}`) {
      case "GET /.well-known/openid-configuration":
        return json(response, 200, {
          issuer,
          authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
          token_endpoint: `${issuer}/protocol/openid-connect/token`,
          revocation_endpoint: `${issuer}/protocol/openid-connect/revoke`,
          userinfo_endpoint: `${issuer}/protocol/openid-connect/userinfo`,
          jwks_uri: `${issuer}/protocol/openid-connect/certs`,
          id_token_signing_alg_values_supported: ["RS256"],
          scopes_supported: [
            "openid",
            "lazurio-device-entry",
            "lazurio-network-directory",
            HANDOVER_SCOPE,
          ],
        });
      case "GET /protocol/openid-connect/auth": {
        const back = new URL(url.searchParams.get("redirect_uri") ?? "");
        const clientId = url.searchParams.get("client_id") ?? "";
        const code = secret("code");
        if (clientId === "lazurio-app") {
          granted = url.searchParams.get("scope") ?? "";
          nonces.set(code, url.searchParams.get("nonce") ?? "");
        } else {
          // A control server's question: only the handed-over session's cookie answers it.
          if (session === "" || !(request.headers.cookie ?? "").includes(session)) {
            response.writeHead(200, { "content-type": "text/html" });
            response.end("<!doctype html><title>Sign in</title>");
            return;
          }
          codes.set(code, { nonce: url.searchParams.get("nonce") ?? "", clientId });
        }
        back.searchParams.set("code", code);
        back.searchParams.set("state", url.searchParams.get("state") ?? "");
        back.searchParams.set("iss", issuer);
        response.writeHead(302, { location: back.toString() });
        response.end();
        return;
      }
      case "POST /protocol/openid-connect/token": {
        const form = new URLSearchParams(body);
        const nonce = nonces.get(form.get("code") ?? "");
        const scope = form.get("scope") ?? granted;
        const access = token(scope.includes(" ") ? "account" : scope, {
          scope,
          jti: secret("token"),
        });
        secrets.push(access);
        return json(response, 200, {
          ...(nonce === undefined ? {} : { id_token: token("lazurio-app", { nonce }) }),
          access_token: access,
          token_type: "Bearer",
          expires_in: 300,
          refresh_token: secret("refresh"),
          scope,
        });
      }
      case "POST /protocol/openid-connect/revoke":
        response.writeHead(200);
        response.end();
        return;
      case "GET /lazurio-network-directory/networks":
        return json(response, 200, {
          schema: "lazurio.network-directory.v1",
          ...(directory.switch === undefined ? {} : { appRegistration: directory.switch }),
          networks: directory.networks.map((network) => ({
            ...network,
            organizations: [{ id: "example-org" }],
          })),
          personalNetworks: directory.personalNetworks,
        });
      case "POST /lazurio-session-handover/session":
        session = secret("identity");
        response.writeHead(204, {
          "cache-control": "no-store",
          "set-cookie": [
            `KEYCLOAK_IDENTITY=${session}; Path=${REALM}/; SameSite=None; Secure; HttpOnly`,
            `KEYCLOAK_SESSION=${secret("session")}; Path=${REALM}/; SameSite=None; Secure; Max-Age=2592000`,
          ],
        });
        response.end();
        return;
      default:
        response.writeHead(404);
        response.end();
    }
  };
  const server = NodeHttp.createServer((request, response) => {
    void readBody(request).then((body) => serve(request, response, body));
  });
  const auth: StandInAuth = {
    get issuer() {
      return issuer;
    },
    directory,
    codes,
    requests,
    secrets,
    other: () => false,
    close: () => close(server),
  };
  issuer = `http://127.0.0.1:${await listen(server, "127.0.0.1")}${REALM}`;
  return auth;
};

export interface StandInControl {
  readonly url: string;
  readonly requests: Array<string>;
  readonly secrets: Array<string>;
  // Settles once a registration was confirmed.
  readonly confirmed: Promise<void>;
  readonly close: () => Promise<void>;
}

export const startControl = async (
  auth: StandInAuth,
  certificate: Certificate,
): Promise<StandInControl> => {
  const requests: Array<string> = [];
  const secrets: Array<string> = [];
  const secret = (name: string): string => {
    const value = `${name}-${NodeCrypto.randomBytes(12).toString("hex")}`;
    secrets.push(value);
    return value;
  };
  let url = "";
  const states = new Map<string, string>();
  const forms = new Map<string, string>();
  let confirm: () => void = () => {};
  const confirmed = new Promise<void>((resolve) => {
    confirm = resolve;
  });
  const end = (response: NodeHttp.ServerResponse, status: number, headers = {}) => {
    response.writeHead(status, headers);
    response.end();
  };
  const serve = (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    body: string,
  ) => {
    const asked = new URL(request.url ?? "/", url);
    requests.push(`${request.method} ${asked.pathname}`);
    const cookies = request.headers.cookie ?? "";
    const register = /^\/register\/(hskey-authreq-[A-Za-z0-9_-]{24})$/u.exec(asked.pathname)?.[1];
    if (request.method === "GET" && register !== undefined) {
      const state = secret("state");
      states.set(state, register);
      const to = new URL(`${auth.issuer}/protocol/openid-connect/auth`);
      to.search = new URLSearchParams({
        access_type: "offline",
        client_id: "headscale-e2e",
        redirect_uri: `${url}/oidc/callback`,
        response_type: "code",
        scope: "openid",
        state,
        nonce: secret("nonce"),
      }).toString();
      return end(response, 302, {
        location: to.toString(),
        "set-cookie": `state_${state.slice(0, 6)}=${state}; Path=/; HttpOnly; Secure; SameSite=Lax`,
      });
    }
    if (request.method === "GET" && asked.pathname === "/oidc/callback") {
      const state = asked.searchParams.get("state") ?? "";
      const id = states.get(state);
      if (id === undefined || !cookies.includes(`=${state}`)) return end(response, 403);
      if (!auth.codes.has(asked.searchParams.get("code") ?? "")) return end(response, 403);
      const form = secret("confirm");
      forms.set(id, form);
      return end(response, 303, {
        location: `${url}/register/confirm/${id}`,
        "set-cookie": `headscale_register_confirm=${form}; Path=/register/confirm/${id}; HttpOnly; Secure; SameSite=Lax`,
      });
    }
    const confirming = /^\/register\/confirm\/(.+)$/u.exec(asked.pathname)?.[1];
    if (request.method === "POST" && confirming !== undefined) {
      const form = forms.get(confirming);
      if (
        form === undefined ||
        !cookies.includes(`headscale_register_confirm=${form}`) ||
        new URLSearchParams(body).get("headscale_register_confirm") !== form
      ) {
        return end(response, 403);
      }
      forms.delete(confirming);
      end(response, 200);
      confirm();
      return;
    }
    return end(response, 404);
  };
  const server = NodeHttps.createServer(certificate, (request, response) => {
    void readBody(request).then((body) => serve(request, response, body));
  });
  url = `https://localhost:${await listen(server, "127.0.0.1")}`;
  return { url, requests, secrets, confirmed, close: () => close(server) };
};
