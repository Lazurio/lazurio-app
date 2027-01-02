import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import cases from "../../../../packages/shared/navigation/cases.json" with { type: "json" };
import { destinationOf, mayLoad, step, track, windowOpenOf, type Tracked } from "./Navigation.ts";

// The cases of ADR 0002 that the desktop app and the phone apps decide alike. The phone apps run
// the same file against their own rules (apps/mobile), so a rule never changes on one of them only.
const Frame = Schema.Literals(["main", "sub"]);
const Outcome = {
  allowed: Schema.Boolean,
  signingIn: Schema.Boolean,
  signInEnded: Schema.Boolean,
  signInRefusal: Schema.NullOr(Schema.Literals(["provider", "external"])),
};
const Cases = Schema.Struct({
  destinations: Schema.Array(
    Schema.Struct({
      address: Schema.String,
      opens: Schema.Literals(["Lazurio", "SystemBrowser", "Blocked"]),
    }),
  ),
  frames: Schema.Array(
    Schema.Struct({
      address: Schema.String,
      frame: Frame,
      signingIn: Schema.Boolean,
      allowed: Schema.Boolean,
    }),
  ),
  windows: Schema.Array(
    Schema.Struct({
      address: Schema.String,
      signingIn: Schema.Boolean,
      opens: Schema.Literals(["Tab", "SystemBrowser", "SignInProvider", "Refused"]),
    }),
  ),
  navigations: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      steps: Schema.Array(
        Schema.Union([
          Schema.Struct({
            step: Schema.Literals(["Start", "Navigate", "Redirect"]),
            address: Schema.String,
            frame: Frame,
            ...Outcome,
          }),
          Schema.Struct({
            step: Schema.Literals(["Show", "ShowError"]),
            address: Schema.String,
            ...Outcome,
          }),
        ]),
      ),
    }),
  ),
});

const table = Schema.decodeUnknownSync(Cases)(cases);

describe("the shared cases of navigation", () => {
  it.each(table.destinations)("$address opens as $opens", ({ address, opens }) => {
    assert.strictEqual(destinationOf(address)._tag, opens);
  });

  it.each(table.frames)(
    "$address in the $frame frame, signing in $signingIn: $allowed",
    ({ address, allowed, frame, signingIn }) => {
      assert.strictEqual(mayLoad({ kind: "Lazurio", signingIn }, address, frame), allowed);
    },
  );

  it.each(table.windows)(
    "a window for $address, signing in $signingIn: $opens",
    ({ address, opens, signingIn }) => {
      assert.strictEqual(windowOpenOf({ kind: "Lazurio", signingIn }, address), opens);
    },
  );

  it.each(table.navigations)("$name", ({ steps }) => {
    let tracked: Tracked = track("Lazurio");
    for (const entry of steps) {
      const outcome =
        "frame" in entry
          ? step(tracked, { _tag: entry.step, address: entry.address, frame: entry.frame })
          : step(tracked, { _tag: entry.step, address: entry.address });
      tracked = outcome.tracked;
      assert.deepStrictEqual(
        {
          allowed: outcome.allowed,
          signingIn: tracked.shown.signingIn,
          signInEnded: outcome.signInEnded,
          signInRefusal: outcome.signInRefusal ?? null,
        },
        {
          allowed: entry.allowed,
          signingIn: entry.signingIn,
          signInEnded: entry.signInEnded,
          signInRefusal: entry.signInRefusal,
        },
        `${entry.step} ${entry.address}`,
      );
    }
  });
});
