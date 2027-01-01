import { assert, describe, it } from "@effect/vitest";

import { pageKindOf } from "../shared/pageProblem.ts";
import { messages } from "./messages.ts";

describe("Page problem headings by page kind", () => {
  it("distinguishes Environment, Application, Overview, and fallback page in both languages", () => {
    const cases = [
      {
        host: "launchpad.ada.example-org.lazurio.io",
        csFailed: "Prostředí nejde otevřít",
        enFailed: "The Environment can't be opened",
        csSlow: "Prostředí se načítá déle než obvykle",
        enSlow: "The Environment is taking longer than usual",
        csCrashed: "Stránka Prostředí přestala fungovat",
        enCrashed: "The Environment's page stopped working",
      },
      {
        host: "deals.example-org.lazurio.app",
        csFailed: "Aplikace nejde otevřít",
        enFailed: "The Application can't be opened",
        csSlow: "Aplikace se načítá déle než obvykle",
        enSlow: "The Application is taking longer than usual",
        csCrashed: "Aplikace přestala fungovat",
        enCrashed: "The Application stopped working",
      },
      {
        host: "dashboard.lazurio.ai",
        csFailed: "Přehled nejde otevřít",
        enFailed: "The Overview can't be opened",
        csSlow: "Přehled se načítá déle než obvykle",
        enSlow: "The Overview is taking longer than usual",
        csCrashed: "Přehled přestal fungovat",
        enCrashed: "The Overview stopped working",
      },
      {
        host: "auth.lazurio.ai",
        csFailed: "Stránka nejde otevřít",
        enFailed: "The page can't be opened",
        csSlow: "Stránka se načítá déle než obvykle",
        enSlow: "The page is taking longer than usual",
        csCrashed: "Stránka přestala fungovat",
        enCrashed: "The page stopped working",
      },
      {
        host: undefined,
        csFailed: "Stránka nejde otevřít",
        enFailed: "The page can't be opened",
        csSlow: "Stránka se načítá déle než obvykle",
        enSlow: "The page is taking longer than usual",
        csCrashed: "Stránka přestala fungovat",
        enCrashed: "The page stopped working",
      },
    ] as const;

    for (const item of cases) {
      const kind = pageKindOf(item.host);
      assert.strictEqual(messages.cs.page.failedTitles[kind], item.csFailed, String(item.host));
      assert.strictEqual(messages.en.page.failedTitles[kind], item.enFailed, String(item.host));
      assert.strictEqual(messages.cs.page.slowTitles[kind], item.csSlow, String(item.host));
      assert.strictEqual(messages.en.page.slowTitles[kind], item.enSlow, String(item.host));
      assert.strictEqual(messages.cs.page.crashedTitles[kind], item.csCrashed, String(item.host));
      assert.strictEqual(messages.en.page.crashedTitles[kind], item.enCrashed, String(item.host));
    }
  });
});
