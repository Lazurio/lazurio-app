import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import type { SessionHandover } from "./AuthClient.ts";

// One registration of the app's own node, followed by hand (docs/adr/0011): the control server's
// page of the node, Lazurio Auth, back to the control server, and its confirmation. Every address
// is checked before anything goes there, and nothing here knows Electron, so every refusal is
// tested without it.

// Headscale's form of a registration's id. `/auth/<id>` on the same host approves an SSH check and
// is no registration.
const REGISTRATION_ID = /^hskey-authreq-[A-Za-z0-9_-]{24}$/u;
const REGISTER_PATH = "/register/";
const CONFIRM_PATH = "/register/confirm/";
const CALLBACK_PATH = "/oidc/callback";
// Headscale's cookie and form field that tie the confirmation to the browser that signed in.
const CONFIRM_COOKIE = "headscale_register_confirm";

const STEP_WITHIN = Duration.seconds(20);

const plain = (url: URL): boolean => url.username === "" && url.password === "" && url.hash === "";

// The control server's origin; none for an address that is not a bare HTTPS origin.
const controlOriginOf = (controlUrl: string): string | undefined => {
  const url = URL.parse(controlUrl);
  return url !== null &&
    url.protocol === "https:" &&
    plain(url) &&
    url.pathname === "/" &&
    url.search === ""
    ? url.origin
    : undefined;
};

interface Login {
  readonly origin: string;
  readonly id: string;
  readonly address: string;
}

const loginOf = (loginUrl: string, controlUrl: string): Login | undefined => {
  const origin = controlOriginOf(controlUrl);
  const url = URL.parse(loginUrl);
  if (origin === undefined || url === null || url.origin !== origin) return undefined;
  if (!url.pathname.startsWith(REGISTER_PATH)) return undefined;
  const id = url.pathname.slice(REGISTER_PATH.length);
  const address = `${origin}${REGISTER_PATH}${id}`;
  // The whole address, so no credentials, query or fragment either, not even an empty one.
  return REGISTRATION_ID.test(id) && url.href === address ? { origin, id, address } : undefined;
};

// The address of the node's registration, only of its own control server and only of that form; the
// app opens, copies and follows no other.
export const loginAddressOf = (loginUrl: string, controlUrl: string): Option.Option<string> =>
  Option.fromUndefinedOr(loginOf(loginUrl, controlUrl)?.address);

// A cookie as the store holds it, its value left out of every log.
export interface StoredCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string | undefined;
  readonly hostOnly: boolean;
  readonly path: string | undefined;
  readonly secure: boolean;
}

export interface StoreRequest {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly bearer?: Redacted.Redacted<string>;
  readonly form?: Redacted.Redacted<string>;
}

export interface StoreAnswer {
  readonly status: number;
  // Where a redirect leads, as an absolute address; it is never followed by itself.
  readonly location: Option.Option<string>;
}

// The cookies of one network's registration, in memory only (RegistrationStore.ts).
export interface RegistrationStore {
  readonly send: (request: StoreRequest) => Effect.Effect<StoreAnswer, "unreachable">;
  readonly cookies: Effect.Effect<ReadonlyArray<StoredCookie>, "unreadable">;
  // Empties it; how many cookies stayed.
  readonly clear: Effect.Effect<number, "not-cleared">;
}

export type FlowStep =
  | "store"
  | "hand-over"
  | "register"
  | "authorization"
  | "callback"
  | "cookie"
  | "confirmation";

// How a registration ended. Only "confirmed", a 200 to the app's own confirmation, is a success, and
// only once the node runs too (DeviceRegistration). Everything after the confirmation went out has
// `sent`, since the control server may have taken it.
export type FlowResult =
  | { readonly end: "confirmed" }
  // Never worth another try by itself: a wrong address, account or answer.
  | {
      readonly end: "refused";
      readonly step: FlowStep;
      readonly reason: string;
      readonly status?: number;
      readonly signIn?: true;
      readonly sent?: true;
    }
  // Nothing went wrong but the network: worth another try.
  | { readonly end: "failed"; readonly step: FlowStep; readonly status?: number }
  // The confirmation went out and no answer came.
  | { readonly end: "unanswered"; readonly status?: number }
  // What the app checks right before the confirmation no longer holds; nothing was confirmed.
  | { readonly end: "stopped"; readonly reason: string };

export interface FlowOptions {
  readonly controlUrl: string;
  readonly loginUrl: string;
  // Lazurio Auth's authorization endpoint from its discovery.
  readonly authorizationEndpoint: string;
  readonly handover: SessionHandover;
  readonly store: RegistrationStore;
  // Called at the last moment before the confirmation, in the same step that sends it: why not, or
  // none, after which the permission is spent.
  readonly beforeConfirmation: Effect.Effect<Option.Option<string>>;
}

const refused = (
  step: FlowStep,
  reason: string,
  more: { readonly status?: number; readonly signIn?: true; readonly sent?: true } = {},
): FlowResult => ({ end: "refused", step, reason, ...more });

const isRedirect = (status: number): boolean => status === 302 || status === 303;

const doubled = (parameters: URLSearchParams): boolean => {
  const names = [...parameters.keys()];
  return new Set(names).size !== names.length;
};

const sameEndpoint = (url: URL, endpoint: string): boolean => {
  const wanted = URL.parse(endpoint);
  return (
    wanted !== null &&
    plain(url) &&
    url.origin === wanted.origin &&
    url.pathname === wanted.pathname
  );
};

// Why the control server's redirect to Lazurio Auth is refused: anywhere but its authorization
// endpoint, any parameter twice, or a return anywhere but to this control server.
const authorizationRefusal = (
  url: URL | null,
  endpoint: string,
  origin: string,
): string | undefined => {
  if (url === null || !sameEndpoint(url, endpoint)) return "another-address";
  const query = url.searchParams;
  if (doubled(query)) return "parameter-twice";
  if (query.get("redirect_uri") !== `${origin}${CALLBACK_PATH}`) return "another-return";
  if ((query.get("client_id") ?? "") === "" || (query.get("state") ?? "") === "") {
    return "parameter-missing";
  }
  if (query.get("response_type") !== "code") return "response-type";
  // They would replace the parameters checked above, or the way the answer comes back.
  if (query.has("request") || query.has("request_uri")) return "request-object";
  if ((query.get("response_mode") ?? "query") !== "query") return "response-mode";
  return undefined;
};

const callbackRefusal = (
  url: URL | null,
  origin: string,
  state: string | null,
): string | undefined => {
  if (url === null || !sameEndpoint(url, `${origin}${CALLBACK_PATH}`)) return "another-address";
  const query = url.searchParams;
  if (doubled(query)) return "parameter-twice";
  if (query.has("error")) return "auth-error";
  if ((query.get("code") ?? "") === "" || query.get("state") !== state) return "another-answer";
  return undefined;
};

export const register = Effect.fn("RegistrationFlow.register")(function* (options: FlowOptions) {
  const { store } = options;
  const login = loginOf(options.loginUrl, options.controlUrl);
  if (login === undefined) return refused("register", "another-address");
  const confirmUrl = `${login.origin}${CONFIRM_PATH}${login.id}`;

  const ask = (request: StoreRequest) =>
    store
      .send(request)
      .pipe(Effect.timeoutOption(STEP_WITHIN), Effect.option, Effect.map(Option.flatten));
  // The redirect of a GET, or how the flow ends without one.
  const redirectOf = (step: FlowStep, url: string): Effect.Effect<URL | null | FlowResult> =>
    ask({ method: "GET", url }).pipe(
      Effect.map((answer) => {
        if (Option.isNone(answer)) return { end: "failed", step } as const;
        const { status, location } = answer.value;
        if (status >= 500) return { end: "failed", step, status } as const;
        if (!isRedirect(status) || Option.isNone(location)) {
          // Lazurio Auth answers its sign-in page where the session it was handed does not count.
          return step === "authorization"
            ? refused(step, "page", { status, signIn: true })
            : refused(step, "answer", { status });
        }
        return URL.parse(location.value);
      }),
    );

  // The store belongs to this registration only: what an earlier one left would answer for it.
  const left = yield* store.clear.pipe(Effect.orElseSucceed(() => -1));
  if (left !== 0) return refused("store", "not-empty");

  const handed = yield* ask({
    method: "POST",
    url: options.handover.url,
    bearer: options.handover.token,
  });
  if (Option.isNone(handed)) return { end: "failed", step: "hand-over" } as const;
  if (handed.value.status === 401) {
    return refused("hand-over", "answer", { status: 401, signIn: true });
  }
  if (handed.value.status !== 204) {
    return { end: "failed", step: "hand-over", status: handed.value.status } as const;
  }

  const authorization = yield* redirectOf("register", login.address);
  if (authorization !== null && "end" in authorization) return authorization;
  const wrongAuthorization = authorizationRefusal(
    authorization,
    options.authorizationEndpoint,
    login.origin,
  );
  if (authorization === null || wrongAuthorization !== undefined) {
    return refused("register", wrongAuthorization ?? "another-address");
  }

  const callback = yield* redirectOf("authorization", authorization.href);
  if (callback !== null && "end" in callback) return callback;
  const wrongCallback = callbackRefusal(
    callback,
    login.origin,
    authorization.searchParams.get("state"),
  );
  if (callback === null || wrongCallback !== undefined) {
    return refused("authorization", wrongCallback ?? "another-address");
  }

  const confirmation = yield* redirectOf("callback", callback.href);
  if (confirmation !== null && "end" in confirmation) return confirmation;
  if (confirmation?.href !== confirmUrl) return refused("callback", "another-address");

  const cookies = yield* store.cookies.pipe(Effect.orElseSucceed(() => []));
  const named = cookies.filter((cookie) => cookie.name === CONFIRM_COOKIE);
  const [cookie] = named;
  if (
    cookie === undefined ||
    named.length !== 1 ||
    !cookie.hostOnly ||
    !cookie.secure ||
    cookie.domain !== confirmation.hostname ||
    cookie.path !== confirmation.pathname ||
    cookie.value === ""
  ) {
    return refused("cookie", named.length > 1 ? "twice" : "another");
  }

  const stop = yield* options.beforeConfirmation;
  if (Option.isSome(stop)) return { end: "stopped", reason: stop.value } as const;
  const answer = yield* ask({
    method: "POST",
    url: confirmUrl,
    form: Redacted.make(new URLSearchParams([[CONFIRM_COOKIE, cookie.value]]).toString()),
  });
  if (Option.isNone(answer)) return { end: "unanswered" } as const;
  const { status } = answer.value;
  if (status === 200) return { end: "confirmed" } as const;
  if (status >= 500) return { end: "unanswered", status } as const;
  return refused("confirmation", "answer", { status, sent: true });
});
