import { assert, describe, it } from "@effect/vitest";

import type { TailnetStatus } from "./bridge.ts";
import { connectAction, ipv4Of, needsPerson, networksToConnect } from "./registration.ts";

const waits = (
  tailnet: string,
  more: Pick<Extract<TailnetStatus, { state: "needs-login" }>, "step" | "problem">,
): TailnetStatus => ({ tailnet, state: "needs-login", canCopySignIn: true, ...more });

const actionOf = (tailnets: ReadonlyArray<TailnetStatus>) =>
  connectAction(networksToConnect(tailnets));

describe("the networks this device is not in", () => {
  it("need nobody while the app connects them by itself", () => {
    const connecting = [waits("example-org", { step: "connecting" })];
    assert.isFalse(needsPerson(connecting));
    assert.strictEqual(actionOf(connecting), "none");
  });

  it("need one click for all that wait for it", () => {
    const click = [waits("example-org", { step: "click" }), waits("other-org", { step: "click" })];
    assert.isTrue(needsPerson(click));
    assert.deepStrictEqual(networksToConnect(click).click, ["example-org", "other-org"]);
    assert.strictEqual(actionOf(click), "connect");
  });

  it("offer the sign-in first, another try after a failure and none where only the browser is left", () => {
    const failed = waits("a", { step: "failed", problem: "unreachable" });
    const signIn = waits("b", { step: "failed", problem: "sign-in" });
    const browser = waits("c", { step: "browser", problem: "not-listed" });
    assert.strictEqual(actionOf([failed, signIn]), "sign-in");
    assert.strictEqual(actionOf([failed, browser]), "again");
    assert.strictEqual(actionOf([browser]), "none");
    assert.isTrue(needsPerson([browser]));
  });

  it("show the IPv4 address an Admin sees", () => {
    assert.strictEqual(ipv4Of(["fd7a:115c:a1e0::1", "100.64.0.7"]), "100.64.0.7");
    assert.isUndefined(ipv4Of(["fd7a:115c:a1e0::1"]));
  });
});
