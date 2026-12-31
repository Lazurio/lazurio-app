import { assert, describe, it } from "@effect/vitest";

import { messages } from "./messages.ts";

// The network runs and the Environment does not answer. The app cannot tell an outage from a
// computer that still waits for its approval, so the page names both and claims neither.
describe("The page in the place of an Environment that does not answer", () => {
  const { cs, en } = { cs: messages.cs.waiting, en: messages.en.waiting };

  it("says that the Environment is not available, that it opens by itself and whom to ask", () => {
    assert.strictEqual(cs.unreachableTitle, "Prostředí teď není dostupné");
    assert.strictEqual(en.unreachableTitle, "The Environment is not available now");
    assert.match(cs.unreachableLead, /otevře se samo/iu);
    assert.match(en.unreachableLead, /opens by itself/u);
    assert.match(cs.unreachableLead, /ozvěte se Adminovi své Organizace/u);
    assert.match(en.unreachableLead, /contact your Organization's Admin/u);
  });

  it("names the approval only as a condition of a new computer", () => {
    assert.match(cs.unreachableLead, /Nový počítač musí nejdřív schválit/u);
    assert.match(en.unreachableLead, /new computer has to be approved/u);
  });

  it("never sends the person to Tailscale: the app is in the network itself", () => {
    for (const words of [cs, en]) {
      assert.notMatch(`${words.unreachableTitle} ${words.unreachableLead}`, /tailscale/iu);
    }
  });
});
