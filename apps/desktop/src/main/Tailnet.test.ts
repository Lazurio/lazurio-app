import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { NodeStateSchema, ProxyEndpointSchema } from "@lazurio/app-contracts/tailnet/v1";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import {
  afterEvent,
  afterReply,
  decodeTailnets,
  pacDataUrl,
  pacScript,
  proxyForHost,
  reportOf,
  servingTailnet,
  startingBoard,
  statusOf,
  withRegistration,
} from "./Tailnet.ts";
import { fromText } from "./TailnetDirectory.ts";

// Evaluates a PAC script the way Chromium does, with its one helper this script uses.
const findProxy = (script: string, host: string): string => {
  const dnsDomainIs = (name: string, domain: string) => name.endsWith(domain);
  const evaluate = new Function(
    "dnsDomainIs",
    "url",
    "host",
    `${script}\nreturn FindProxyForURL(url, host);`,
  );
  return evaluate(dnsDomainIs, `https://${host}/`, host) as string;
};

describe("pacScript", () => {
  const script = pacScript(["Example-Org.Lazurio.io.", "other-org.lazurio.io"], {
    host: "127.0.0.1",
    port: 41234,
  });

  it("sends the tailnets' names to the proxy", () => {
    assert.strictEqual(
      findProxy(script, "launchpad.alice.example-org.lazurio.io"),
      "PROXY 127.0.0.1:41234",
    );
    assert.strictEqual(
      findProxy(script, "LAUNCHPAD.BOB.OTHER-ORG.LAZURIO.IO"),
      "PROXY 127.0.0.1:41234",
    );
    assert.strictEqual(findProxy(script, "example-org.lazurio.io"), "PROXY 127.0.0.1:41234");
  });

  it("sends a name with the root's trailing dot to the proxy too", () => {
    assert.strictEqual(
      findProxy(script, "launchpad.alice.example-org.lazurio.io."),
      "PROXY 127.0.0.1:41234",
    );
    assert.strictEqual(findProxy(script, "example-org.lazurio.io.."), "PROXY 127.0.0.1:41234");
  });

  it("sends every other name directly, look-alikes included", () => {
    assert.strictEqual(findProxy(script, "auth.lazurio.ai"), "DIRECT");
    assert.strictEqual(findProxy(script, "evil-example-org.lazurio.io"), "DIRECT");
    assert.strictEqual(findProxy(script, "example-org.lazurio.io.attacker.example"), "DIRECT");
  });

  it("sends everything directly when there is no tailnet", () => {
    assert.strictEqual(
      findProxy(pacScript([], { host: "127.0.0.1", port: 1 }), "launchpad.example-org.lazurio.io"),
      "DIRECT",
    );
  });

  it("travels as a data: URL", () => {
    const url = pacDataUrl(script);
    assert.match(url, /^data:application\/x-ns-proxy-autoconfig;base64,/u);
    assert.strictEqual(atob(url.slice(url.indexOf(",") + 1)), script);
  });
});

describe("statusOf", () => {
  it("reports what the node is doing", () => {
    const state = (value: Parameters<typeof create<typeof NodeStateSchema>>[1]) =>
      statusOf(create(NodeStateSchema, value));
    assert.deepStrictEqual(state({ tailnet: "example", state: { case: "starting", value: {} } }), {
      tailnet: "example",
      state: "starting",
    });
    assert.deepStrictEqual(
      state({
        tailnet: "example",
        state: { case: "needsLogin", value: { loginUrl: "https://x/" } },
      }),
      { tailnet: "example", state: "needs-login", canCopySignIn: false, step: "click" },
    );
    assert.deepStrictEqual(
      state({
        tailnet: "example",
        state: {
          case: "running",
          value: {
            addresses: ["100.64.0.9"],
            name: "alice-app",
            nodeKey: `nodekey:${"01".repeat(32)}`,
          },
        },
      }),
      {
        tailnet: "example",
        state: "running",
        addresses: ["100.64.0.9"],
        name: "alice-app",
        code: "59BH-A1AX",
        approval: "unknown",
      },
    );
    assert.deepStrictEqual(
      state({ tailnet: "example", state: { case: "stopped", value: { reason: "gone" } } }),
      { tailnet: "example", state: "stopped", problem: "gone" },
    );
  });
});

describe("decodeTailnets", () => {
  it.effect("reads the tailnets of the development setting", () =>
    Effect.gen(function* () {
      const tailnets = yield* decodeTailnets(
        '[{"tailnet":"example","controlUrl":"https://headscale.example-org.lazurio.io","hostname":"alice-app","domains":["example-org.lazurio.io"]}]',
      );
      assert.strictEqual(tailnets[0]?.tailnet, "example");
    }),
  );

  it.effect("refuses a setting without its fields", () =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(decodeTailnets('[{"tailnet":"example"}]'));
      assert.isTrue(Exit.isFailure(result));
    }),
  );
});

describe("the registration's part of a status", () => {
  const login = {
    tailnet: "example",
    state: "needs-login",
    canCopySignIn: false,
    step: "click",
  } as const;
  const report = (init: MessageInitShape<typeof NodeStateSchema>) =>
    reportOf(create(NodeStateSchema, { tailnet: "example", ...init }));

  it("hands over what the registration needs of a node's report", () => {
    assert.deepStrictEqual(
      report({ state: { case: "needsLogin", value: { loginUrl: "https://x/" } } }),
      { state: "needs-login", loginUrl: "https://x/" },
    );
    assert.deepStrictEqual(
      report({ state: { case: "running", value: { nodeKey: "nodekey:00" } } }),
      { state: "running", nodeKey: "nodekey:00" },
    );
    assert.deepStrictEqual(report({ state: { case: "starting", value: {} } }), { state: "other" });
  });

  it("tells a window what a waiting network needs, and only whether there is an address", () => {
    const shown = withRegistration([login], {
      view: () => ({ state: "needs-login", step: "failed", problem: "unreachable" }),
      hasAddress: () => true,
    });
    assert.deepStrictEqual(shown, [
      { ...login, canCopySignIn: true, step: "failed", problem: "unreachable" },
    ]);
  });

  it("says nothing of a sign-in before the start's reply told whether the node is new", () => {
    assert.deepStrictEqual(
      withRegistration([login], { view: () => ({ state: "starting" }), hasAddress: () => true }),
      [{ tailnet: "example", state: "starting" }],
    );
  });

  it("leaves a status alone that the registration knows nothing of", () => {
    const stopped = { tailnet: "example", state: "stopped", problem: "refused" } as const;
    assert.deepStrictEqual(
      withRegistration([stopped], {
        view: () => ({ state: "needs-login", step: "click" }),
        hasAddress: () => false,
      }),
      [stopped],
    );
  });
});

describe("the tailnet board", () => {
  const starting = { tailnet: "example", state: "starting" } as const;
  const running = {
    tailnet: "example",
    state: "running",
    addresses: ["100.64.0.9"],
    approval: "unknown",
  } as const;
  const login = {
    tailnet: "example",
    state: "needs-login",
    canCopySignIn: false,
    step: "click",
  } as const;
  const failed = { tailnet: "example", state: "stopped", problem: "refused" } as const;

  it("keeps a node's report when the reply to its start comes after it", () => {
    const board = afterReply(afterEvent(startingBoard(["example"]), login), starting);
    assert.deepStrictEqual(board.statuses, [login]);
  });

  it("takes a node's report that comes after the reply", () => {
    const board = afterEvent(afterReply(startingBoard(["example"]), starting), running);
    assert.deepStrictEqual(board.statuses, [running]);
  });

  it("always takes a failed start", () => {
    const board = afterReply(afterEvent(startingBoard(["example"]), login), failed);
    assert.deepStrictEqual(board.statuses, [failed]);
  });
});

describe("servingTailnet", () => {
  const tailnets = [
    {
      tailnet: "example-org",
      controlUrl: "https://headscale.example-org.lazurio.io",
      hostname: "app",
      domains: ["example-org.lazurio.io"],
    },
    {
      tailnet: "personal",
      controlUrl: "https://headscale.personal.lazurio.io",
      hostname: "app",
      domains: [".Alice.Personal.Lazurio.io."],
    },
  ];

  it("names the tailnet whose domains serve the address, as the PAC script routes it", () => {
    assert.strictEqual(
      servingTailnet(tailnets, "https://launchpad.bob.example-org.lazurio.io/"),
      "example-org",
    );
    assert.strictEqual(servingTailnet(tailnets, "https://example-org.lazurio.io/"), "example-org");
    assert.strictEqual(
      servingTailnet(tailnets, "https://notes.alice.personal.lazurio.io./x"),
      "personal",
    );
    assert.strictEqual(
      servingTailnet(tailnets, "https://LAUNCHPAD.ALICE.PERSONAL.LAZURIO.IO/"),
      "personal",
    );
  });

  // A network that serves Organizations in several zones, with the suffixes Lazurio Auth's
  // directory answers for it (NetworkDirectory): each zone's pages go through it.
  it("routes every zone of a shared network through it", () => {
    const shared = [
      {
        tailnet: "shared-host",
        controlUrl: "https://headscale.shared-host.lazurio.io",
        hostname: "app",
        domains: ["first-org.lazurio.io", "second-org.lazurio.io"],
      },
    ];
    for (const address of [
      "https://launchpad.ada.first-org.lazurio.io/",
      "https://launchpad.ben.second-org.lazurio.io/",
    ]) {
      assert.strictEqual(servingTailnet(shared, address), "shared-host");
      assert.match(
        findProxy(
          pacScript(shared[0]?.domains ?? [], { host: "127.0.0.1", port: 41234 }),
          new URL(address).hostname,
        ),
        /^PROXY /u,
      );
    }
    assert.strictEqual(
      servingTailnet(shared, "https://launchpad.cy.third-org.lazurio.io/"),
      undefined,
    );
  });

  it("names none for other names, look-alikes and what is not an address", () => {
    assert.isUndefined(servingTailnet(tailnets, "https://dashboard.lazurio.ai/"));
    assert.isUndefined(servingTailnet(tailnets, "https://evil-example-org.lazurio.io/"));
    assert.isUndefined(
      servingTailnet(tailnets, "https://example-org.lazurio.io.attacker.example/"),
    );
    assert.isUndefined(servingTailnet(tailnets, "not an address"));
    assert.isUndefined(servingTailnet([], "https://launchpad.bob.example-org.lazurio.io/"));
  });
});

describe("the PAC script of a directory", () => {
  it.effect("builds for what a mixed directory joins, a suffix outside ASCII among them", () =>
    Effect.gen(function* () {
      const directory = yield* fromText(
        JSON.stringify([
          {
            tailnet: "accent",
            controlUrl: "https://headscale.org.lazurio.io",
            domains: ["ž.lazurio.io"],
          },
          {
            tailnet: "org",
            controlUrl: "https://headscale.org.lazurio.io",
            domains: ["org.lazurio.io"],
          },
        ]),
        "Desk",
      );
      const domains = directory.tailnets.flatMap((tailnet) => tailnet.domains);
      const url = pacDataUrl(pacScript(domains, { host: "127.0.0.1", port: 1 }));
      assert.isTrue(url.startsWith("data:application/x-ns-proxy-autoconfig;base64,"));
      assert.deepStrictEqual(domains, ["org.lazurio.io"]);
    }),
  );
});

describe("proxyForHost", () => {
  const tailnets = [
    {
      tailnet: "example-org",
      controlUrl: "https://headscale.example-org.lazurio.io",
      hostname: "app",
      domains: ["example-org.lazurio.io"],
    },
  ];
  const proxy = create(ProxyEndpointSchema, {
    host: "127.0.0.1",
    port: 41234,
    username: "u",
    password: "p",
  });

  it("gives the helper's proxy for a host in a tailnet's domains", () => {
    assert.deepStrictEqual(
      proxyForHost(tailnets, proxy, "launchpad.bob.example-org.lazurio.io"),
      Option.some(proxy),
    );
    assert.deepStrictEqual(
      proxyForHost(tailnets, proxy, "Launchpad.Bob.Example-Org.Lazurio.io."),
      Option.some(proxy),
    );
  });

  it("gives none for a host outside every tailnet, a look-alike or what is no host", () => {
    for (const host of [
      "dashboard.lazurio.ai",
      "evil-example-org.lazurio.io",
      "example-org.lazurio.io.attacker.example",
      "user@launchpad.bob.example-org.lazurio.io",
      "attacker.example/launchpad.bob.example-org.lazurio.io",
      "launchpad.bob.example-org.lazurio.io:8443",
      "",
    ]) {
      assert.deepStrictEqual(proxyForHost(tailnets, proxy, host), Option.none(), host);
    }
    assert.deepStrictEqual(
      proxyForHost([], proxy, "launchpad.bob.example-org.lazurio.io"),
      Option.none(),
    );
  });
});
