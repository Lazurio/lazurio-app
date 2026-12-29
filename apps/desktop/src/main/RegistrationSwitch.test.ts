import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { registrationAllowed } from "./RegistrationSwitch.ts";

const STABLE = "0.1.15";
const NIGHTLY = "0.1.16-nightly.20261229.3";

describe("whether the app may register its device by itself", () => {
  it("is allowed by the literal true of Lazurio Auth's answer, in every build", () => {
    assert.isTrue(registrationAllowed(Option.some(true), STABLE));
    assert.isTrue(registrationAllowed(Option.some(true), NIGHTLY));
  });

  it("is forbidden by any other value, in every build", () => {
    for (const value of [false, null, undefined, "true", 1, {}, []]) {
      assert.isFalse(registrationAllowed(Option.some(value), STABLE), String(value));
      assert.isFalse(registrationAllowed(Option.some(value), NIGHTLY), String(value));
    }
  });

  // The nightly's exception goes once Lazurio Auth has the switch on (missingAllowed).
  it("takes a missing value as allowed in a nightly build only", () => {
    assert.isTrue(registrationAllowed(Option.none(), NIGHTLY));
    for (const version of [STABLE, "0.0.0", "0.1.16-beta.1", "0.1.16-nightly", "nightly"]) {
      assert.isFalse(registrationAllowed(Option.none(), version), version);
    }
  });
});
