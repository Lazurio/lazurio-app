import { assert, describe, it } from "@effect/vitest";

import { pageKindOf } from "../shared/pageProblem.ts";
import { messages } from "./messages.ts";

describe("Page problem headings by page kind", () => {
  it("distinguishes Environment, Application, Overview, and fallback page in both languages", () => {
    const cases = [
      {
        host: "launchpad.ada.example-org.lazurio.io",
        csFailed: "Prostředí se nenačetlo",
        enFailed: "The Environment did not load",
        csCrashed: "Stránka Prostředí přestala fungovat",
        enCrashed: "The Environment's page stopped working",
      },
      {
        host: "deals.example-org.lazurio.app",
        csFailed: "Aplikace se nenačetla",
        enFailed: "The Application did not load",
        csCrashed: "Aplikace přestala fungovat",
        enCrashed: "The Application stopped working",
      },
      {
        host: "dashboard.lazurio.ai",
        csFailed: "Přehled se nenačetl",
        enFailed: "The Overview did not load",
        csCrashed: "Přehled přestal fungovat",
        enCrashed: "The Overview stopped working",
      },
      {
        host: "auth.lazurio.ai",
        csFailed: "Stránka se nenačetla",
        enFailed: "The page did not load",
        csCrashed: "Stránka přestala fungovat",
        enCrashed: "The page stopped working",
      },
      {
        host: undefined,
        csFailed: "Stránka se nenačetla",
        enFailed: "The page did not load",
        csCrashed: "Stránka přestala fungovat",
        enCrashed: "The page stopped working",
      },
    ] as const;

    for (const item of cases) {
      const kind = pageKindOf(item.host);
      assert.strictEqual(messages.cs.page.failedTitles[kind], item.csFailed, String(item.host));
      assert.strictEqual(messages.en.page.failedTitles[kind], item.enFailed, String(item.host));
      assert.strictEqual(messages.cs.page.crashedTitles[kind], item.csCrashed, String(item.host));
      assert.strictEqual(messages.en.page.crashedTitles[kind], item.enCrashed, String(item.host));
    }
  });
});
