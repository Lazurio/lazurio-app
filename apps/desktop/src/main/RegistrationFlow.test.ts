import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import {
  loginAddressOf,
  register,
  type FlowOptions,
  type StoreAnswer,
  type StoreRequest,
  type StoredCookie,
} from "./RegistrationFlow.ts";

const CONTROL = "https://headscale.example-org.lazurio.io";
const ID = `hskey-authreq-${"a".repeat(24)}`;
const OTHER_ID = `hskey-authreq-${"b".repeat(24)}`;
const LOGIN = `${CONTROL}/register/${ID}`;
const CONFIRM = `${CONTROL}/register/confirm/${ID}`;
const AUTHORIZE = "https://auth.example.test/realms/workspace/protocol/openid-connect/auth";
const HANDOVER = "https://auth.example.test/realms/workspace/lazurio-session-handover/session";

const authorization = (changes: Record<string, string | null> = {}, more = ""): string => {
  const url = new URL(AUTHORIZE);
  const parameters: Record<string, string | null> = {
    client_id: "headscale-example-org",
    redirect_uri: `${CONTROL}/oidc/callback`,
    response_type: "code",
    scope: "openid",
    state: "the-state",
    nonce: "the-nonce",
    ...changes,
  };
  for (const [name, value] of Object.entries(parameters)) {
    if (value !== null) url.searchParams.set(name, value);
  }
  return `${url.href}${more}`;
};
const callback = (query = "code=the-code&state=the-state") => `${CONTROL}/oidc/callback?${query}`;
const cookie: StoredCookie = {
  name: "headscale_register_confirm",
  value: "the-cookie",
  domain: "headscale.example-org.lazurio.io",
  hostOnly: true,
  path: `/register/confirm/${ID}`,
  secure: true,
};

const answers = (status: number, location?: string): StoreAnswer => ({
  status,
  location: Option.fromUndefinedOr(location),
});

interface Script {
  readonly handover?: StoreAnswer | "unreachable";
  readonly login?: StoreAnswer | "unreachable";
  readonly authorize?: StoreAnswer | "unreachable";
  readonly callback?: StoreAnswer | "unreachable";
  readonly confirm?: StoreAnswer | "unreachable" | "never";
  readonly cookies?: ReadonlyArray<StoredCookie>;
  readonly left?: number | "not-cleared";
  readonly loginUrl?: string;
  readonly controlUrl?: string;
  readonly before?: FlowOptions["beforeConfirmation"];
}

// A walk through a control server and Lazurio Auth that answer as the script says, with everything
// the walk sent.
const walk = Effect.fn("walk")(function* (script: Script) {
  const sent: Array<StoreRequest> = [];
  const said = (answer: StoreAnswer | "unreachable" | "never") =>
    answer === "never"
      ? Effect.never
      : answer === "unreachable"
        ? Effect.fail("unreachable" as const)
        : Effect.succeed(answer);
  const result = yield* register({
    controlUrl: script.controlUrl ?? CONTROL,
    loginUrl: script.loginUrl ?? LOGIN,
    authorizationEndpoint: AUTHORIZE,
    handover: { url: HANDOVER, token: Redacted.make("the-token") },
    beforeConfirmation: script.before ?? Effect.succeedNone,
    store: {
      clear:
        script.left === "not-cleared"
          ? Effect.fail("not-cleared" as const)
          : Effect.succeed(script.left ?? 0),
      cookies: Effect.succeed(script.cookies ?? [cookie]),
      send: (request) => {
        sent.push(request);
        const { pathname, origin } = new URL(request.url);
        if (request.url === HANDOVER) return said(script.handover ?? answers(204));
        if (origin === new URL(AUTHORIZE).origin) {
          return said(script.authorize ?? answers(302, callback()));
        }
        if (pathname === "/oidc/callback") return said(script.callback ?? answers(303, CONFIRM));
        if (request.method === "POST") return said(script.confirm ?? answers(200));
        return said(script.login ?? answers(302, authorization()));
      },
    },
  });
  const confirmations = sent.filter(
    (request) => request.method === "POST" && request.url !== HANDOVER,
  );
  return { result, sent, confirmations };
});

const BAD_LOGINS: ReadonlyArray<string> = [
  `${CONTROL}/auth/${ID}`,
  `${CONTROL}/register/confirm/${ID}`,
  `${CONTROL}/register/${ID}/`,
  `${CONTROL}/register/${ID}?next=1`,
  `${CONTROL}/register/${ID}?`,
  `${CONTROL}/register/${ID}#x`,
  `${CONTROL}/register/${ID}x`,
  `${CONTROL}/register/nodekey:00`,
  `${CONTROL}/register/../auth/${ID}`,
  `${CONTROL}//register/${ID}`,
  `${CONTROL}:8443/register/${ID}`,
  `http://headscale.example-org.lazurio.io/register/${ID}`,
  `https://user:secret@headscale.example-org.lazurio.io/register/${ID}`,
  `https://headscale.example-org.lazurio.io.evil.example/register/${ID}`,
  `https://evil.example/register/${ID}`,
  "file:///etc/passwd",
  "javascript:alert(1)",
  "lazurio-app://shell/index.html",
  "",
];

describe("the address of a node's registration", () => {
  it("is taken from the node's own control server only, in a registration's form only", () => {
    assert.strictEqual(Option.getOrUndefined(loginAddressOf(LOGIN, CONTROL)), LOGIN);
    assert.strictEqual(Option.getOrUndefined(loginAddressOf(LOGIN, `${CONTROL}/`)), LOGIN);
    for (const wrong of BAD_LOGINS) {
      assert.isTrue(Option.isNone(loginAddressOf(wrong, CONTROL)), wrong);
    }
  });

  it("is not taken from a control server without HTTPS or with more than its host", () => {
    for (const control of [
      "http://headscale.example-org.lazurio.io",
      `${CONTROL}/path`,
      `${CONTROL}/?x=1`,
      "not an address",
    ]) {
      assert.isTrue(Option.isNone(loginAddressOf(LOGIN, control)), control);
    }
    const clear = (address: string) => address.replace("https://", "http://");
    assert.isTrue(Option.isNone(loginAddressOf(clear(LOGIN), clear(CONTROL))));
  });
});

describe("the walk of one registration", () => {
  it.effect(
    "hands the session over, follows the address and confirms with the cookie's value",
    () =>
      Effect.gen(function* () {
        const { result, sent } = yield* walk({});
        assert.deepStrictEqual(result, { end: "confirmed" });
        assert.deepStrictEqual(
          sent.map(({ method, url }) => [method, url]),
          [
            ["POST", HANDOVER],
            ["GET", LOGIN],
            ["GET", authorization()],
            ["GET", callback()],
            ["POST", CONFIRM],
          ],
        );
        // Only Lazurio Auth gets the token.
        assert.deepStrictEqual(
          sent.map(({ bearer }) => bearer !== undefined),
          [true, false, false, false, false],
        );
        const form = sent.at(-1)?.form;
        assert.strictEqual(
          form === undefined ? undefined : Redacted.value(form),
          "headscale_register_confirm=the-cookie",
        );
      }),
  );

  it.effect("sends nothing to an address that is no registration of this control server", () =>
    Effect.gen(function* () {
      for (const loginUrl of BAD_LOGINS) {
        const { result, sent } = yield* walk({ loginUrl });
        assert.strictEqual(result.end, "refused", loginUrl);
        assert.deepStrictEqual(sent, [], loginUrl);
      }
    }),
  );

  it.effect("starts only with an empty store", () =>
    Effect.gen(function* () {
      for (const left of [1, "not-cleared"] as const) {
        const { result, sent } = yield* walk({ left });
        assert.deepInclude(result, { end: "refused", step: "store" });
        assert.deepStrictEqual(sent, []);
      }
    }),
  );

  it.effect("goes to Lazurio Auth only with this control server's own question", () =>
    Effect.gen(function* () {
      for (const [wrong, reason] of [
        ["https://evil.example/auth?x=1", "another-address"],
        [
          authorization().replace("/openid-connect/auth", "/openid-connect/logout"),
          "another-address",
        ],
        [authorization().replace("https://", "https://user:secret@"), "another-address"],
        [authorization().replace("https://", "http://"), "another-address"],
        ["not an address", "another-address"],
        [authorization({ redirect_uri: "https://evil.example/oidc/callback" }), "another-return"],
        [authorization({ redirect_uri: `${CONTROL}/oidc/callback/` }), "another-return"],
        [authorization({ redirect_uri: null }), "another-return"],
        [authorization({}, "&client_id=another"), "parameter-twice"],
        [
          authorization({}, `&redirect_uri=${encodeURIComponent("https://evil.example")}`),
          "parameter-twice",
        ],
        [authorization({}, "&state=another"), "parameter-twice"],
        [authorization({ client_id: null }), "parameter-missing"],
        [authorization({ state: null }), "parameter-missing"],
        [authorization({ response_type: "token" }), "response-type"],
        [authorization({ request: "x" }), "request-object"],
        [authorization({ request_uri: "https://evil.example" }), "request-object"],
        [authorization({ response_mode: "form_post" }), "response-mode"],
      ] as const) {
        const { result, sent } = yield* walk({ login: answers(302, wrong) });
        assert.deepStrictEqual(result, { end: "refused", step: "register", reason }, wrong);
        // Nothing went on from the control server's answer.
        assert.lengthOf(sent, 2, wrong);
      }
    }),
  );

  it.effect("comes back only to this control server, with one answer to its own question", () =>
    Effect.gen(function* () {
      for (const [wrong, reason] of [
        ["https://evil.example/oidc/callback?code=c&state=the-state", "another-address"],
        [`${CONTROL}/oidc/other?code=c&state=the-state`, "another-address"],
        [callback("code=c&state=another"), "another-answer"],
        [callback("code=c"), "another-answer"],
        [callback("state=the-state"), "another-answer"],
        [callback("code=c&code=d&state=the-state"), "parameter-twice"],
        [callback("error=access_denied&state=the-state"), "auth-error"],
      ] as const) {
        const { result, sent } = yield* walk({ authorize: answers(302, wrong) });
        assert.deepStrictEqual(result, { end: "refused", step: "authorization", reason }, wrong);
        assert.lengthOf(sent, 3, wrong);
      }
    }),
  );

  it.effect("asks for a new sign-in where Lazurio Auth shows a page or refuses the session", () =>
    Effect.gen(function* () {
      const page = yield* walk({ authorize: answers(200) });
      assert.deepInclude(page.result, { end: "refused", step: "authorization", signIn: true });
      assert.lengthOf(page.confirmations, 0);
      const refused = yield* walk({ handover: answers(401) });
      assert.deepInclude(refused.result, { end: "refused", step: "hand-over", signIn: true });
      assert.lengthOf(refused.sent, 1);
    }),
  );

  it.effect("confirms only the registration it started with", () =>
    Effect.gen(function* () {
      for (const wrong of [
        `${CONTROL}/register/confirm/${OTHER_ID}`,
        `${CONFIRM}?x=1`,
        `${CONTROL}/auth/${ID}`,
        `https://evil.example/register/confirm/${ID}`,
      ]) {
        const { result, confirmations } = yield* walk({ callback: answers(303, wrong) });
        assert.deepStrictEqual(
          result,
          { end: "refused", step: "callback", reason: "another-address" },
          wrong,
        );
        assert.lengthOf(confirmations, 0);
      }
      // An account outside the Organization, and one Headscale does not take: no redirect at all.
      const outside = yield* walk({ callback: answers(403) });
      assert.deepInclude(outside.result, { end: "refused", step: "callback", status: 403 });
      assert.lengthOf(outside.confirmations, 0);
    }),
  );

  it.effect("takes the confirmation's cookie of exactly this host and path, and only one", () =>
    Effect.gen(function* () {
      for (const cookies of [
        [],
        [{ ...cookie, name: "another" }],
        [{ ...cookie, domain: ".lazurio.io", hostOnly: false }],
        [{ ...cookie, hostOnly: false }],
        [{ ...cookie, domain: "headscale.other-org.lazurio.io" }],
        [{ ...cookie, path: "/" }],
        [{ ...cookie, path: `/register/confirm/${OTHER_ID}` }],
        [{ ...cookie, secure: false }],
        [{ ...cookie, value: "" }],
        [cookie, { ...cookie, domain: ".lazurio.io", hostOnly: false, value: "planted" }],
      ]) {
        const { result, confirmations } = yield* walk({ cookies });
        assert.deepInclude(result, { end: "refused", step: "cookie" });
        assert.lengthOf(confirmations, 0);
      }
    }),
  );

  it.effect("asks once more right before the confirmation, and sends none when it may not", () =>
    Effect.gen(function* () {
      const { result, confirmations } = yield* walk({
        before: Effect.succeedSome("newer-address"),
      });
      assert.deepStrictEqual(result, { end: "stopped", reason: "newer-address" });
      assert.lengthOf(confirmations, 0);
    }),
  );

  it.effect("counts only a 200 to its own confirmation", () =>
    Effect.gen(function* () {
      for (const answer of [
        answers(410),
        answers(403),
        answers(303, `${CONTROL}/ok`),
        answers(204),
      ]) {
        const { result } = yield* walk({ confirm: answer });
        assert.deepInclude(result, { end: "refused", step: "confirmation", sent: true });
      }
      assert.deepStrictEqual((yield* walk({ confirm: "unreachable" })).result, {
        end: "unanswered",
      });
      assert.deepInclude((yield* walk({ confirm: answers(502) })).result, { end: "unanswered" });
    }),
  );

  it.effect("tells a network that does not answer from an answer it refuses", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual((yield* walk({ login: "unreachable" })).result, {
        end: "failed",
        step: "register",
      });
      assert.deepInclude((yield* walk({ handover: answers(503) })).result, {
        end: "failed",
        step: "hand-over",
      });
      assert.deepInclude((yield* walk({ authorize: answers(502) })).result, {
        end: "failed",
        step: "authorization",
      });
      assert.deepInclude((yield* walk({ login: answers(404) })).result, {
        end: "refused",
        step: "register",
      });
    }),
  );

  it.effect("waits only so long for an answer to the confirmation", () =>
    Effect.gen(function* () {
      const walking = yield* Effect.forkChild(walk({ confirm: "never" }));
      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual((yield* Fiber.join(walking)).result, { end: "unanswered" });
    }),
  );
});
