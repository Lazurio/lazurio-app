import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { handOverOf, make, type Document } from "./IntegrationSignIn.ts";

const origin = "https://launchpad.one.example.lazurio.io";
const session = "a".repeat(32);
const address = `${origin}/api/integrations/app-return?session=${session}`;

describe("handOverOf", () => {
  it("knows exactly an Environment's hand-over", () => {
    assert.deepStrictEqual(handOverOf(address), { origin, session });
  });

  it("knows nothing else", () => {
    for (const other of [
      address.replace("https:", "http:"),
      address.replace("lazurio.io", "lazurio.io.example.test"),
      address.replace("launchpad.", "chat."),
      address.replace("lazurio.io/", "lazurio.io:8443/"),
      address.replace("https://", "https://user@"),
      address.replace("app-return", "app-return/start"),
      `${address}a`,
      `${address}&session=${session}`,
      `${address}&next=1`,
      `${address}#part`,
      address.toUpperCase(),
      "about:blank",
    ]) {
      assert.isUndefined(handOverOf(other), other);
    }
  });
});

// The page of a tab, which stays where it is.
const frame = {
  origin,
  url: `${origin}/integrations`,
  detached: false,
  isDestroyed: () => false,
};
const document: Document = {
  contents: {
    mainFrame: frame,
    getURL: () => frame.url,
    isDestroyed: () => false,
    isFocused: () => true,
    isLoadingMainFrame: () => false,
    on: () => {},
    off: () => {},
  },
  frame,
  address: frame.url,
  documentId: 1,
  currentDocumentId: () => 1,
};

// One attempt against an Environment that answers the start with `opens`: the requests it got and
// the addresses the browser was given.
const attempt = Effect.fn("attempt")(function* (
  opens: (redirect: string) => { readonly url: string; readonly state: string },
  subject: Option.Option<string> = Option.some("https://auth.example.test/realms/one/person"),
) {
  const requests: Array<string> = [];
  const opened = yield* Deferred.make<string>();
  const browser: Array<string> = [];
  const run = make({
    auth: {
      sessionId: Effect.succeedSome("one"),
      accountSubject: Effect.succeed(subject),
      changes: Stream.never,
    },
    fetch: async (url, init) => {
      const path = url.replace(`${origin}/api/integrations`, "");
      requests.push(path);
      if (path !== "/app-return/start") return Response.json({ kind: "cancelled" });
      const { port } = JSON.parse(String(init.body)) as { readonly port: number };
      return Response.json(opens(`http://localhost:${port}/api/oauth/callback`));
    },
    openBrowser: (target) =>
      Effect.sync(() => browser.push(target)).pipe(
        Effect.andThen(Deferred.succeed(opened, target)),
        Effect.asVoid,
      ),
    locale: "en",
  });
  const fiber = yield* run({ origin, session }, document).pipe(Effect.forkChild);
  return { fiber, opened, requests, browser };
});

describe("IntegrationSignIn", () => {
  it.live("ends the sign-in at the Environment when it is interrupted", () =>
    Effect.gen(function* () {
      const { fiber, opened, requests } = yield* attempt((redirect) => ({
        url: `https://service.example.test/authorize?state=s&redirect_uri=${encodeURIComponent(redirect)}`,
        state: "s",
      }));
      yield* Deferred.await(opened);
      yield* Fiber.interrupt(fiber);
      assert.deepStrictEqual(requests, ["/app-return/start", "/cancel"]);
    }),
  );

  it.live("opens only a service that returns to its own port", () =>
    Effect.gen(function* () {
      for (const opens of [
        // Another port, no return address, another state, a page of Lazurio and plain HTTP.
        () => ({
          url: "https://service.example.test/?state=s&redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fapi%2Foauth%2Fcallback",
          state: "s",
        }),
        () => ({ url: "https://service.example.test/?state=s", state: "s" }),
        (to: string) => ({
          url: `https://service.example.test/?state=t&redirect_uri=${encodeURIComponent(to)}`,
          state: "s",
        }),
        (to: string) => ({
          url: `https://auth.lazurio.ai/?state=s&redirect_uri=${encodeURIComponent(to)}`,
          state: "s",
        }),
        (to: string) => ({
          url: `http://service.example.test/?state=s&redirect_uri=${encodeURIComponent(to)}`,
          state: "s",
        }),
      ]) {
        const { fiber, requests, browser } = yield* attempt(opens);
        yield* Fiber.join(fiber);
        assert.deepStrictEqual(browser, []);
        assert.deepStrictEqual(requests, ["/app-return/start", "/cancel"]);
      }
    }),
  );

  it.live("starts nothing for an account it cannot name", () =>
    Effect.gen(function* () {
      const { fiber, requests } = yield* attempt(() => ({ url: "", state: "" }), Option.none());
      yield* Fiber.join(fiber);
      assert.deepStrictEqual(requests, ["/cancel"]);
    }),
  );
});
