import { assert, describe, it } from "@effect/vitest";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import {
  AuthUnreachableError,
  NetworkDirectoryError,
  type DirectoryNetwork,
  type RegistrationDirectory,
} from "./AuthClient.ts";
import { make, type DeviceRegistration } from "./DeviceRegistration.ts";
import type { StoreAnswer, StoredCookie } from "./RegistrationFlow.ts";

const AUTHORIZE = "https://auth.example.test/realms/workspace/protocol/openid-connect/auth";
const HANDOVER = "https://auth.example.test/realms/workspace/lazurio-session-handover/session";
const KEY = `nodekey:${"01".repeat(32)}`;
const NEW_KEY = `nodekey:${"02".repeat(32)}`;

const controlOf = (tailnet: string) => `https://headscale.${tailnet}.lazurio.io`;
const loginOf = (tailnet: string, letter = "a") =>
  `${controlOf(tailnet)}/register/hskey-authreq-${letter.repeat(24)}`;
const network = (tailnet: string): DirectoryNetwork => ({
  tailnet,
  controlUrl: controlOf(tailnet),
});

type Step = "hand-over" | "login" | "authorize" | "callback" | "confirm";

interface Harness {
  readonly registration: DeviceRegistration;
  readonly app: {
    sessionId: string | undefined;
    directory: Effect.Effect<RegistrationDirectory, AuthUnreachableError | NetworkDirectoryError>;
    allowed: boolean;
    handoverGranted: boolean;
  };
  // Runs before the control server or Lazurio Auth answers a step, and may answer it otherwise.
  readonly at: Map<Step, Effect.Effect<StoreAnswer | undefined | "unreachable">>;
  // Whether the control server connects a confirmed node by itself.
  readonly server: { connects: boolean };
  readonly confirmed: Array<string>;
  readonly steps: Array<string>;
  // The node's addresses asked at the control server.
  readonly opened: Array<string>;
  readonly asked: Array<string>;
  // What a request for a new address brings; by default the node reports a new one.
  readonly answersRequest: { with: (tailnet: string) => void };
  readonly holds: { now: number; most: number };
  readonly stores: { opened: number; cleared: number };
  readonly notices: Array<ReadonlyArray<string>>;
  // Lets everything that waits for no time run.
  readonly settle: Effect.Effect<void>;
}

const harness = (tailnets: ReadonlyArray<string> = ["example"]) =>
  Effect.gen(function* () {
    const steps: Array<string> = [];
    const opened: Array<string> = [];
    const confirmed: Array<string> = [];
    const asked: Array<string> = [];
    const notices: Array<ReadonlyArray<string>> = [];
    const holds = { now: 0, most: 0 };
    const stores = { opened: 0, cleared: 0 };
    const server = { connects: true };
    const at: Harness["at"] = new Map();
    const app: Harness["app"] = {
      sessionId: "session-1",
      directory: Effect.succeed({
        networks: tailnets.map(network),
        appRegistration: Option.some(true),
      }),
      allowed: true,
      handoverGranted: true,
    };
    let registration: DeviceRegistration | undefined;
    const answersRequest: Harness["answersRequest"] = {
      with: (tailnet) =>
        registration?.reported(tailnet, {
          state: "needs-login",
          loginUrl: loginOf(tailnet, "n"),
        }),
    };
    const made = yield* make({
      networks: tailnets.map((tailnet) => ({ tailnet, controlUrl: controlOf(tailnet) })),
      auth: {
        sessionId: Effect.sync(() => Option.fromUndefinedOr(app.sessionId)),
        accountName: Effect.succeedSome("Alice Example"),
        registrationDirectory: Effect.suspend(() => {
          steps.push("directory");
          return app.directory;
        }),
        authorizationEndpoint: Effect.succeedSome(AUTHORIZE),
        sessionHandover: Effect.sync(() =>
          app.handoverGranted
            ? Option.some({ url: HANDOVER, token: Redacted.make("token") })
            : Option.none(),
        ),
      },
      allowed: () => app.allowed,
      requestLogin: (tailnet) =>
        Effect.sync(() => {
          asked.push(tailnet);
          answersRequest.with(tailnet);
          return true;
        }),
      restarts: {
        hold: Effect.sync(() => {
          holds.now += 1;
          holds.most = Math.max(holds.most, holds.now);
        }),
        release: Effect.sync(() => {
          holds.now -= 1;
        }),
      },
      joined: (names) => Effect.sync(() => void notices.push(names)),
      openStore: (tailnet) => {
        stores.opened += 1;
        const control = controlOf(tailnet);
        let id = "";
        const cookie = (): StoredCookie => ({
          name: "headscale_register_confirm",
          value: "value",
          domain: new URL(control).hostname,
          hostOnly: true,
          path: `/register/confirm/${id}`,
          secure: true,
        });
        const usual = (step: Step): StoreAnswer => {
          const to = (status: number, location?: string) => ({
            status,
            location: Option.fromUndefinedOr(location),
          });
          switch (step) {
            case "hand-over":
              return to(204);
            case "login": {
              const url = new URL(AUTHORIZE);
              url.search = new URLSearchParams({
                client_id: "headscale",
                redirect_uri: `${control}/oidc/callback`,
                response_type: "code",
                state: "state",
              }).toString();
              return to(302, url.href);
            }
            case "authorize":
              return to(302, `${control}/oidc/callback?code=code&state=state`);
            case "callback":
              return to(303, `${control}/register/confirm/${id}`);
            case "confirm":
              return to(200);
          }
        };
        return {
          clear: Effect.sync(() => {
            stores.cleared += 1;
            return 0;
          }),
          cookies: Effect.sync(() => [cookie()]),
          send: ({ url, method }) =>
            Effect.gen(function* () {
              const { pathname } = new URL(url);
              const step: Step =
                url === HANDOVER
                  ? "hand-over"
                  : url.startsWith(AUTHORIZE)
                    ? "authorize"
                    : pathname === "/oidc/callback"
                      ? "callback"
                      : method === "POST"
                        ? "confirm"
                        : "login";
              if (step === "login") {
                id = pathname.slice("/register/".length);
                opened.push(url);
              }
              steps.push(`${tailnet}:${step}`);
              if (step === "confirm") confirmed.push(url);
              const other = yield* at.get(step) ?? Effect.undefined;
              if (other === "unreachable") return yield* Effect.fail("unreachable" as const);
              const answer = other ?? usual(step);
              if (step === "confirm" && answer.status === 200 && server.connects) {
                registration?.reported(tailnet, { state: "running", nodeKey: KEY });
              }
              return answer;
            }),
        };
      },
    });
    registration = made;
    return {
      registration: made,
      app,
      at,
      server,
      confirmed,
      steps,
      opened,
      asked,
      answersRequest,
      holds,
      stores,
      notices,
      settle,
    } satisfies Harness;
  });

const waits = (registration: DeviceRegistration, tailnet = "example", letter = "a") =>
  registration.reported(tailnet, { state: "needs-login", loginUrl: loginOf(tailnet, letter) });

// Lets every fiber run on until it waits for time or for a report.
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 500 }), Effect.asVoid);
const pass = (time: Duration.Input) =>
  settle.pipe(Effect.andThen(TestClock.adjust(time)), Effect.andThen(settle));

const refuses = (error: NetworkDirectoryError["reason"]) =>
  Effect.fail(new NetworkDirectoryError({ reason: error }));

describe("a new node in the run that made it", () => {
  it.effect("is registered without a click, whichever of its reports comes first", () =>
    Effect.gen(function* () {
      for (const order of ["reply", "address"]) {
        const { registration, confirmed, settle, stores, notices } = yield* harness();
        if (order === "reply") {
          registration.started("example", true);
          yield* settle;
          waits(registration);
        } else {
          waits(registration);
          // Before the reply nobody knows whether the node is new, so nothing is asked.
          yield* settle;
          assert.deepStrictEqual(registration.view("example"), { state: "starting" });
          assert.lengthOf(confirmed, 0);
          registration.started("example", true);
        }
        yield* settle;
        assert.lengthOf(confirmed, 1, order);
        // In the network, but not connected to it: whether its Admin approved it, the app cannot tell.
        assert.deepStrictEqual(registration.view("example"), {
          state: "running",
          approval: "unknown",
          joined: { by: "account", name: "Alice Example" },
        });
        // Emptied before and after its use.
        assert.deepStrictEqual(stores, { opened: 1, cleared: 2 });
        assert.deepStrictEqual(notices, [["example"]]);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("goes through several networks one after another", () =>
    Effect.gen(function* () {
      const { registration, steps, settle, notices } = yield* harness(["one", "two"]);
      for (const tailnet of ["one", "two"]) {
        registration.started(tailnet, true);
        waits(registration, tailnet);
      }
      yield* settle;
      const order = steps.filter((step) => step !== "directory").map((step) => step.split(":")[0]);
      assert.deepStrictEqual(order, [...Array(5).fill("one"), ...Array(5).fill("two")]);
      // The list is read anew for each of them.
      assert.lengthOf(
        steps.filter((step) => step === "directory"),
        2,
      );
      assert.deepStrictEqual(notices, [["one", "two"]]);
    }).pipe(Effect.scoped),
  );

  it.effect("is asked for its address when it reports none by itself", () =>
    Effect.gen(function* () {
      const { registration, asked, confirmed, settle } = yield* harness();
      registration.started("example", true);
      registration.reported("example", { state: "needs-login", loginUrl: "" });
      yield* settle;
      assert.deepStrictEqual(asked, []);
      yield* pass("10 seconds");
      assert.deepStrictEqual(asked, ["example"]);
      assert.deepStrictEqual(confirmed, [
        loginOf("example", "n").replace("/register/", "/register/confirm/"),
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("what waits for a click", () => {
  // Each case ends with a waiting node and no permission: whatever time passes, nothing is sent.
  const waitsForClick = Effect.fn("waitsForClick")(function* (test: Harness) {
    const before = test.confirmed.length;
    yield* pass("1 hour");
    assert.lengthOf(test.confirmed, before);
    const view = test.registration.view("example");
    assert.strictEqual(view?.state, "needs-login");
    if (view?.state === "needs-login") assert.notStrictEqual(view.step, "connecting");
    // The click then connects it.
    test.registration.reported("example", { state: "needs-login", loginUrl: "" });
    yield* test.registration.connect;
    yield* test.settle;
    assert.lengthOf(test.confirmed, before + 1);
    assert.deepStrictEqual(test.asked.slice(-1), ["example"]);
  });

  it.effect("a node with a state, as one expired, removed, restored or cut off by a restart", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      test.registration.started("example", false);
      waits(test.registration);
      yield* waitsForClick(test);
      assert.lengthOf(test.confirmed, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("a node that ran in this run and lost its registration", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      test.registration.started("example", true);
      waits(test.registration);
      yield* test.settle;
      assert.lengthOf(test.confirmed, 1);
      waits(test.registration, "example", "b");
      yield* waitsForClick(test);
    }).pipe(Effect.scoped),
  );

  it.effect("a new node that ran before the start's reply came", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      test.registration.reported("example", { state: "running", nodeKey: KEY });
      test.registration.started("example", true);
      waits(test.registration);
      yield* waitsForClick(test);
    }).pipe(Effect.scoped),
  );

  it.effect("an address that left the app, before the reply, after it and during the walk", () =>
    Effect.gen(function* () {
      const early = yield* harness();
      waits(early.registration);
      assert.deepStrictEqual(
        yield* early.registration.leaveApp("example"),
        Option.some(loginOf("example")),
      );
      early.registration.started("example", true);
      yield* waitsForClick(early);

      const during = yield* harness();
      during.at.set(
        "authorize",
        during.registration.leaveApp("example").pipe(Effect.as(undefined)),
      );
      during.registration.started("example", true);
      waits(during.registration);
      yield* during.settle;
      assert.lengthOf(during.confirmed, 0);
      during.at.clear();
      yield* waitsForClick(during);
      // Its cookies went all the same.
      assert.strictEqual(during.stores.cleared, during.stores.opened * 2);
    }).pipe(Effect.scoped),
  );

  it.effect("a sign-out, before the walk and at any of its steps", () =>
    Effect.gen(function* () {
      for (const step of [undefined, "hand-over", "login", "authorize", "callback"] as const) {
        const test = yield* harness();
        const signOut = Effect.sync(() => {
          test.app.sessionId = undefined;
          test.registration.endAll();
        });
        if (step === undefined) yield* signOut;
        else test.at.set(step, signOut.pipe(Effect.andThen(settle), Effect.as(undefined)));
        test.registration.started("example", true);
        waits(test.registration);
        yield* test.settle;
        assert.lengthOf(test.confirmed, 0, step);
        // The walk ends where it stands and sends nothing more.
        assert.strictEqual(test.steps.at(-1), step && `example:${step}`);
        assert.strictEqual(test.holds.now, 0, step);
        assert.strictEqual(test.stores.cleared, test.stores.opened * 2, step);
        // Another sign-in brings no permission back.
        test.at.clear();
        test.app.sessionId = "session-2";
        test.registration.signedIn();
        yield* waitsForClick(test);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("an answer the app does not take", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      test.at.set(
        "login",
        Effect.succeed({ status: 302, location: Option.some("https://evil.example/") }),
      );
      test.registration.started("example", true);
      waits(test.registration);
      yield* test.settle;
      assert.deepStrictEqual(test.registration.view("example"), {
        state: "needs-login",
        step: "failed",
        problem: "refused",
      });
      test.at.clear();
      yield* waitsForClick(test);
    }).pipe(Effect.scoped),
  );
});

describe("a click", () => {
  const clicked = Effect.fn("clicked")(function* (
    prepare: (test: Harness) => void,
    wait: Effect.Effect<void>,
  ) {
    const test = yield* harness();
    test.registration.started("example", false);
    waits(test.registration);
    prepare(test);
    yield* test.registration.connect;
    yield* test.settle;
    yield* wait;
    return test;
  });

  it.effect("allows for 10 minutes and not longer", () =>
    Effect.gen(function* () {
      const comesBackAfter = Effect.fn("comesBackAfter")(function* (minutes: number) {
        const test = yield* clicked(
          ({ at }) => {
            at.set("hand-over", Effect.succeed("unreachable"));
          },
          pass(`${minutes} minutes`),
        );
        test.at.clear();
        yield* pass("1 hour");
        return test.confirmed.length;
      });
      assert.strictEqual(yield* comesBackAfter(4), 1);
      assert.strictEqual(yield* comesBackAfter(11), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("ends within a walk that took longer, as when the computer slept", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      // The clock jumps while the walk stands still, as over a sleep.
      test.at.set("callback", TestClock.setTime(Date.UTC(2027, 0, 1)).pipe(Effect.as(undefined)));
      test.registration.started("example", false);
      waits(test.registration);
      yield* test.registration.connect;
      yield* test.settle;
      yield* pass("1 hour");
      assert.lengthOf(test.confirmed, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("ends when the clock is set back", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2027, 0, 1));
      const test = yield* harness();
      test.at.set("callback", TestClock.setTime(Date.UTC(2026, 0, 1)).pipe(Effect.as(undefined)));
      test.registration.started("example", false);
      waits(test.registration);
      yield* test.registration.connect;
      yield* test.settle;
      assert.lengthOf(test.confirmed, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("serves every waiting network and none that already runs", () =>
    Effect.gen(function* () {
      const { registration, asked, confirmed, settle } = yield* harness(["one", "two", "three"]);
      for (const tailnet of ["one", "two", "three"]) registration.started(tailnet, false);
      waits(registration, "one");
      registration.reported("two", { state: "running", nodeKey: KEY });
      waits(registration, "three");
      yield* registration.connect;
      yield* settle;
      assert.deepStrictEqual(asked, ["one", "three"]);
      assert.lengthOf(confirmed, 2);
      // A device that had a state may be approved already, so the app says it does not know.
      assert.deepInclude(registration.view("one"), { state: "running", approval: "unknown" });
    }).pipe(Effect.scoped),
  );
});

describe("right before each registration", () => {
  const ends = Effect.fn("ends")(function* (prepare: (test: Harness) => void) {
    const test = yield* harness();
    prepare(test);
    test.registration.started("example", true);
    waits(test.registration);
    yield* test.settle;
    assert.lengthOf(test.confirmed, 0);
    // Not one request to the control server or a hand-over either.
    assert.strictEqual(test.stores.opened, 0);
    return test.registration.view("example");
  });

  it.effect("the network has to be in Lazurio Auth's list, with the same control server", () =>
    Effect.gen(function* () {
      const listing = (networks: ReadonlyArray<DirectoryNetwork>) => (test: Harness) => {
        test.app.directory = Effect.succeed({ networks, appRegistration: Option.some(true) });
      };
      const own = network("example");
      for (const networks of [
        [],
        [network("another")],
        [{ ...own, controlUrl: "https://headscale.other.lazurio.io" }],
        [{ ...own, controlUrl: "http://headscale.example.lazurio.io" }],
        [own, { ...own, controlUrl: "https://headscale.other.lazurio.io" }],
        [own, own],
      ]) {
        assert.deepStrictEqual(yield* ends(listing(networks)), {
          state: "needs-login",
          step: "browser",
          problem: "not-listed",
        });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("Lazurio Auth has to allow it", () =>
    Effect.gen(function* () {
      const view = yield* ends((test) => {
        test.app.allowed = false;
      });
      assert.deepStrictEqual(view, {
        state: "needs-login",
        step: "browser",
        problem: "switched-off",
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "the list is read anew, so a switch turned off counts in an app that ran for days",
    () =>
      Effect.gen(function* () {
        const test = yield* harness(["example", "later"]);
        test.registration.started("example", true);
        waits(test.registration);
        yield* test.settle;
        assert.lengthOf(test.confirmed, 1);
        yield* pass("3 days");
        test.app.allowed = false;
        test.registration.started("later", true);
        waits(test.registration, "later");
        yield* test.settle;
        assert.lengthOf(test.confirmed, 1);
      }).pipe(Effect.scoped),
  );

  it.effect("the account has to be signed in with the session it began with", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      // Another session at the first walk's end: nothing is confirmed with the old one's cookies.
      let walks = 0;
      test.at.set(
        "callback",
        Effect.sync(() => {
          walks += 1;
          if (walks === 1) test.app.sessionId = "session-2";
          return undefined;
        }),
      );
      test.registration.started("example", true);
      waits(test.registration);
      yield* test.settle;
      assert.strictEqual(walks, 2);
      assert.lengthOf(test.confirmed, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("waits for a sign-in with its permission, where the session does not do", () =>
    Effect.gen(function* () {
      for (const prepare of [
        (test: Harness) => {
          test.app.directory = refuses("scope-not-granted");
        },
        (test: Harness) => {
          test.app.directory = refuses("unauthorized");
        },
        (test: Harness) => {
          test.app.handoverGranted = false;
        },
        (test: Harness) => {
          test.at.set("authorize", Effect.succeed({ status: 200, location: Option.none() }));
        },
      ]) {
        const test = yield* harness();
        const { directory } = test.app;
        prepare(test);
        test.registration.started("example", true);
        waits(test.registration);
        yield* pass("1 hour");
        assert.lengthOf(test.confirmed, 0);
        assert.deepStrictEqual(test.registration.view("example"), {
          state: "needs-login",
          step: "failed",
          problem: "sign-in",
        });
        test.app.directory = directory;
        test.app.handoverGranted = true;
        test.at.clear();
        test.app.sessionId = "session-2";
        test.registration.signedIn();
        yield* test.settle;
        assert.lengthOf(test.confirmed, 1);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("tries again by itself after no answer, and says so meanwhile", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      const { directory } = test.app;
      test.app.directory = Effect.fail(new AuthUnreachableError({ operation: "networks" }));
      test.registration.started("example", true);
      waits(test.registration);
      yield* test.settle;
      assert.deepInclude(test.registration.view("example"), { problem: "unreachable" });
      test.app.directory = directory;
      yield* pass("14 seconds");
      assert.lengthOf(test.confirmed, 0);
      yield* pass("1 second");
      assert.lengthOf(test.confirmed, 1);
    }).pipe(Effect.scoped),
  );
});

describe("the newest address", () => {
  it.effect("is the only one confirmed: a walk over an older one starts anew", () =>
    Effect.gen(function* () {
      for (const step of ["login", "callback"] as const) {
        const test = yield* harness();
        let changed = false;
        test.at.set(
          step,
          Effect.sync(() => {
            if (!changed) waits(test.registration, "example", "b");
            changed = true;
            return undefined;
          }),
        );
        test.registration.started("example", true);
        waits(test.registration);
        yield* test.settle;
        assert.deepStrictEqual(test.confirmed, [
          loginOf("example", "b").replace("/register/", "/register/confirm/"),
        ]);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("is not chased at once forever", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      let letter = 98;
      test.at.set(
        "callback",
        Effect.sync(() => {
          waits(test.registration, "example", String.fromCharCode(letter));
          letter += 1;
          return undefined;
        }),
      );
      test.registration.started("example", true);
      waits(test.registration);
      yield* test.settle;
      assert.strictEqual(letter, 98 + 4);
      assert.lengthOf(test.confirmed, 0);
    }).pipe(Effect.scoped),
  );

  // The control server forgets a registration after 15 minutes, and its page then answers 410.
  const forgets = (test: Harness, letter: string) => {
    const gone = `example:gone-${letter}`;
    test.at.set(
      "login",
      Effect.sync(() => {
        if (test.opened.at(-1) !== loginOf("example", letter)) return undefined;
        test.steps.push(gone);
        return { status: 410, location: Option.none<string>() };
      }),
    );
    return () => test.steps.filter((step) => step === gone).length;
  };

  it.effect(
    "is asked for with the same permission once the control server forgot the last one",
    () =>
      Effect.gen(function* () {
        for (const by of ["new-node", "click"] as const) {
          const test = yield* harness();
          const gone = forgets(test, "a");
          test.registration.started("example", by === "new-node");
          test.answersRequest.with = (tailnet) =>
            waits(test.registration, tailnet, gone() === 0 ? "a" : "b");
          waits(test.registration);
          if (by === "click") yield* test.registration.connect;
          yield* test.settle;
          yield* pass("10 seconds");
          assert.strictEqual(gone(), 1);
          assert.deepStrictEqual(test.confirmed, [
            loginOf("example", "b").replace("/register/", "/register/confirm/"),
          ]);
          assert.deepInclude(test.registration.view("example"), {
            joined: { by: "account", name: "Alice Example" },
          });
        }
      }).pipe(Effect.scoped),
  );

  it.effect("is waited for while the node says only the forgotten one again", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      const gone = forgets(test, "a");
      test.answersRequest.with = (tailnet) => waits(test.registration, tailnet, "a");
      test.registration.started("example", true);
      waits(test.registration);
      yield* test.settle;
      assert.isFalse(test.registration.hasAddress("example"));
      yield* pass("40 seconds");
      assert.deepInclude(test.registration.view("example"), { problem: "unreachable" });
      assert.strictEqual(gone(), 1);
      waits(test.registration, "example", "b");
      yield* pass("15 seconds");
      assert.strictEqual(gone(), 1);
      assert.deepStrictEqual(test.confirmed, [
        loginOf("example", "b").replace("/register/", "/register/confirm/"),
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the app in place of the forgotten one", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      forgets(test, "a");
      test.answersRequest.with = () => undefined;
      test.registration.started("example", true);
      waits(test.registration);
      yield* test.settle;
      test.answersRequest.with = (tailnet) => waits(test.registration, tailnet, "b");
      assert.deepStrictEqual(
        yield* test.registration.leaveApp("example"),
        Option.some(loginOf("example", "b")),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("of another host is never followed nor given out", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      test.answersRequest.with = () => {};
      test.registration.started("example", true);
      test.registration.reported("example", {
        state: "needs-login",
        loginUrl: loginOf("evil"),
      });
      yield* pass("1 minute");
      assert.lengthOf(test.steps, 0);
      assert.isFalse(test.registration.hasAddress("example"));
    }).pipe(Effect.scoped),
  );
});

describe("the end of a registration", () => {
  it.effect("is no success without a running node", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      test.server.connects = false;
      test.registration.started("example", true);
      waits(test.registration);
      yield* test.settle;
      assert.deepStrictEqual(test.registration.view("example"), {
        state: "needs-login",
        step: "connecting",
      });
      yield* pass("1 minute");
      assert.deepStrictEqual(test.registration.view("example"), {
        state: "needs-login",
        step: "failed",
        problem: "not-finished",
      });
      assert.deepStrictEqual(test.notices, []);
      // The permission went with the confirmation: no second one by itself.
      yield* pass("1 hour");
      assert.lengthOf(test.confirmed, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("names no account when the node runs without the app's own 200", () =>
    Effect.gen(function* () {
      for (const answer of [
        { status: 410, location: Option.none<string>() },
        "unreachable" as const,
      ]) {
        const test = yield* harness();
        test.at.set(
          "confirm",
          Effect.sync(() => {
            test.registration.reported("example", { state: "running", nodeKey: KEY });
            return answer;
          }),
        );
        test.registration.started("example", true);
        waits(test.registration);
        yield* test.settle;
        assert.deepStrictEqual(test.registration.view("example"), {
          state: "running",
          approval: "unknown",
          joined: { by: "unknown" },
        });
        assert.deepStrictEqual(test.notices, []);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("names no account when the node runs only long after an unanswered confirmation", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      test.at.set("confirm", Effect.succeed("unreachable" as const));
      test.registration.started("example", true);
      waits(test.registration);
      yield* pass("1 minute");
      assert.deepInclude(test.registration.view("example"), { problem: "not-finished" });
      test.registration.reported("example", { state: "running", nodeKey: KEY });
      assert.deepInclude(test.registration.view("example"), { joined: { by: "unknown" } });
    }).pipe(Effect.scoped),
  );

  it.effect("spends the permission as the confirmation goes out, not with its answer", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      test.at.set("confirm", Effect.never);
      test.registration.started("example", true);
      waits(test.registration);
      yield* test.settle;
      assert.lengthOf(test.confirmed, 1);
      assert.strictEqual(test.holds.now, 0);
      // The address may be confirmed by now, so it is of no more use to anybody.
      assert.isTrue(Option.isNone(yield* test.registration.leaveApp("example")));
    }).pipe(Effect.scoped),
  );

  it.effect("names no account when somebody else confirmed before the app did", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      test.at.set(
        "authorize",
        Effect.sync(() => {
          test.registration.reported("example", { state: "running", nodeKey: KEY });
          return undefined;
        }),
      );
      test.registration.started("example", true);
      waits(test.registration);
      yield* test.settle;
      assert.lengthOf(test.confirmed, 0);
      assert.deepInclude(test.registration.view("example"), { joined: { by: "unknown" } });
    }).pipe(Effect.scoped),
  );

  it.effect("has no doubt after the person finished it in the browser", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      test.at.set("login", Effect.succeed({ status: 404, location: Option.none() }));
      test.registration.started("example", true);
      waits(test.registration);
      yield* test.settle;
      yield* test.registration.leaveApp("example");
      test.registration.reported("example", { state: "running", nodeKey: KEY });
      assert.deepStrictEqual(test.registration.view("example"), {
        state: "running",
        approval: "unknown",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("is connected only once the network answered this device's current key", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      const { registration } = test;
      // An answer of a network whose node does not run says nothing.
      registration.answered("example");
      registration.started("example", true);
      waits(registration);
      yield* test.settle;
      assert.deepInclude(registration.view("example"), { approval: "unknown" });
      registration.answered("example");
      assert.deepInclude(registration.view("example"), { approval: "open" });
      // The connection comes back with the same key, as after a sleep.
      registration.reported("example", { state: "other" });
      registration.reported("example", { state: "running", nodeKey: KEY });
      assert.deepInclude(registration.view("example"), { approval: "open" });
      registration.reported("example", { state: "running", nodeKey: NEW_KEY });
      assert.deepInclude(registration.view("example"), { approval: "unknown" });
    }).pipe(Effect.scoped),
  );

  it.effect("says of a personal network that no Organization approves it", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      test.app.directory = Effect.succeed({
        networks: [{ ...network("example"), personal: true }],
        appRegistration: Option.some(true),
      });
      test.registration.started("example", true);
      waits(test.registration);
      yield* test.settle;
      assert.deepInclude(test.registration.view("example"), { personal: true });
    }).pipe(Effect.scoped),
  );
});

describe("the app's restart", () => {
  it.effect("waits while a network may still be registered, at most 2 minutes", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      test.app.directory = Effect.fail(new AuthUnreachableError({ operation: "networks" }));
      test.registration.started("example", true);
      waits(test.registration);
      yield* test.settle;
      assert.strictEqual(test.holds.now, 1);
      yield* pass("119 seconds");
      assert.strictEqual(test.holds.now, 1);
      yield* pass("1 second");
      assert.strictEqual(test.holds.now, 0);
      // The permission itself has no such limit.
      assert.deepInclude(test.registration.view("example"), { problem: "unreachable" });
    }).pipe(Effect.scoped),
  );

  it.effect("goes on as soon as the registration ended, each hold released once", () =>
    Effect.gen(function* () {
      const test = yield* harness();
      test.registration.started("example", true);
      waits(test.registration);
      yield* test.settle;
      assert.deepStrictEqual(test.holds, { now: 0, most: 1 });
      yield* pass("1 hour");
      assert.strictEqual(test.holds.now, 0);
    }).pipe(Effect.scoped),
  );
});
