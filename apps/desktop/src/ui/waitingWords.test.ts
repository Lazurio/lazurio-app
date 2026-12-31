import { assert, describe, it } from "@effect/vitest";

import type { HelpFrom } from "../shared/waitingStep.ts";
import { messages } from "./messages.ts";

// The app cannot tell an outage from a computer that still waits for its approval, so the page
// says what the person can do and claims neither.
describe("The page in the place of an Environment that does not answer", () => {
  const cs = messages.cs.waiting;
  const en = messages.en.waiting;

  it("says that it cannot connect and that the app tries again by itself", () => {
    assert.strictEqual(cs.unreachableTitle, "Nejde se připojit");
    assert.strictEqual(
      cs.unreachableLead,
      "Zkoušíme to znovu. Jakmile to půjde, otevře se to samo.",
    );
    assert.strictEqual(en.unreachableTitle, "Can't connect");
  });

  it("sends the person of a personal network to support, never to an Admin who does not exist", () => {
    for (const line of ["firstTime", "stillNot"] as const) {
      assert.match(cs[line].admin, /Admin/u);
      assert.notMatch(cs[line].admin, /podpo/u);
      assert.match(cs[line].support, /podpo(ra|ře) Lazuria/u);
      assert.notMatch(cs[line].support, /Admin/u);
      assert.match(cs[line].either, /Admin.*u Osobního Prostředí.*podpo(ra|ře) Lazuria/iu);
      assert.notMatch(en[line].admin, /support/u);
      assert.notMatch(en[line].support, /Admin/u);
      assert.match(en[line].either, /Admin.*Personal Environment.*Lazurio support/u);
    }
  });

  it("never describes the state of the system", () => {
    for (const words of [cs, en]) {
      const all = (["admin", "support", "either"] satisfies ReadonlyArray<HelpFrom>)
        .flatMap((who) => [words.firstTime[who], words.stillNot[who]])
        .concat(words.unreachableTitle, words.unreachableLead)
        .join(" ");
      assert.notMatch(all, /síť|síti|dostupn|neodpov|tailscale|network|available|answer/iu);
    }
  });
});
