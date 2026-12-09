import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import {
  launchpadOriginFromPersonalDomain,
  makeCatalog,
  targetFromLaunchpadOrigin,
} from "./NativeChatCatalog.ts";

describe("NativeChatCatalog", () => {
  it("derives validated Native Chat targets strictly from Launchpad origins under .lazurio.io", () => {
    assert.deepStrictEqual(
      targetFromLaunchpadOrigin("https://launchpad.env-work-01.example.lazurio.io/apps/chat"),
      {
        environmentId: "env-work-01.example",
        launchpadOrigin: "https://launchpad.env-work-01.example.lazurio.io",
        chatOrigin: "https://t3code.env-work-01.example.lazurio.io",
      },
    );
    assert.deepStrictEqual(targetFromLaunchpadOrigin("https://launchpad.my-personal.lazurio.io/"), {
      environmentId: "my-personal",
      launchpadOrigin: "https://launchpad.my-personal.lazurio.io",
      chatOrigin: "https://t3code.my-personal.lazurio.io",
    });

    // Rejects non-Launchpad, non-HTTPS, credentialed, ported, and external origins.
    for (const invalid of [
      "https://t3code.env-work-01.example.lazurio.io",
      "https://evil.example.com",
      "http://launchpad.env-work-01.example.lazurio.io",
      "https://launchpad.lazurio.io",
      "https://user:pass@launchpad.env-work-01.example.lazurio.io",
      "https://launchpad.env-work-01.example.lazurio.io:8443",
      "not-a-url",
    ]) {
      assert.isUndefined(targetFromLaunchpadOrigin(invalid), invalid);
    }
  });

  it("derives Launchpad origins only from personal tailnet base domains (<env>.lazurio.io)", () => {
    assert.strictEqual(
      launchpadOriginFromPersonalDomain("my-env.lazurio.io"),
      "https://launchpad.my-env.lazurio.io",
    );
    assert.strictEqual(
      launchpadOriginFromPersonalDomain(".My-Env.Lazurio.IO."),
      "https://launchpad.my-env.lazurio.io",
    );
    // Rejects bare lazurio.io, multi-level org domains, and external domains.
    assert.isUndefined(launchpadOriginFromPersonalDomain("lazurio.io"));
    assert.isUndefined(launchpadOriginFromPersonalDomain("sub.org.lazurio.io"));
    assert.isUndefined(launchpadOriginFromPersonalDomain("my-env.example.com"));
  });

  it("resolves human names and organizations, observes visited URLs, and updates names", () => {
    const catalog = makeCatalog([
      {
        origin: "https://launchpad.env-work-01.example.lazurio.io",
        names: { name: "Pracovní stanice", organization: "Ukázková Organizace" },
      },
      {
        origin: "https://evil.example.com",
        names: { name: "Should be ignored" },
      },
    ]);

    assert.deepStrictEqual(catalog.listAvailable(), [
      {
        environmentId: "env-work-01.example",
        name: "Pracovní stanice",
        organization: "Ukázková Organizace",
      },
    ]);

    const resolved = catalog.resolveTarget("env-work-01.example");
    assert.isTrue(Option.isSome(resolved));
    if (Option.isSome(resolved)) {
      assert.deepStrictEqual(resolved.value, {
        environmentId: "env-work-01.example",
        chatOrigin: "https://t3code.env-work-01.example.lazurio.io",
      });
    }
    assert.isTrue(Option.isNone(catalog.resolveTarget("unknown-env")));

    // Visiting another Environment's Launchpad adds it with readable fallback names, then updates
    // once shell.json provides human names.
    assert.isFalse(catalog.observeUrl("https://evil.example.com/"));
    assert.isTrue(catalog.observeUrl("https://launchpad.team-alpha.acme.lazurio.io/overview"));
    assert.deepStrictEqual(catalog.labelOf("team-alpha.acme"), {
      name: "Team alpha",
    });

    catalog.updateNames("https://launchpad.team-alpha.acme.lazurio.io", {
      name: "Tým Alfa",
      organization: "Acme s.r.o.",
    });
    assert.deepStrictEqual(catalog.labelOf("team-alpha.acme"), {
      name: "Tým Alfa",
      organization: "Acme s.r.o.",
    });
  });
});
