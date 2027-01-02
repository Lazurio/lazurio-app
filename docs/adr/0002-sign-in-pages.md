# 0002 — Which pages a remote view shows: Lazurio, its sign-in, and nothing else

- **Status:** accepted
- **Decided:** 2026-11-14 by Matěj Suchánek, after the first sign-in through the app's tailnet node ([#4](https://github.com/Lazurio/lazurio-app/issues/4))
- **Amended:** 2026-11-15 by Matěj Suchánek: `lazurio.app` with its subdomains, for an Organization's production applications (point 1, decisions 0239 and 0248)
- **Amended:** 2026-12-05 by the product owner: the window takes the sign-in over from the app with one request (point 4); the same day, by the coordinator of Lazurio App, what a sign-out ends (point 4); 2026-12-27: only an issuer that names the hand-over is asked for it (point 4)
- **Related:**
  - decision 0248 of the [Lazurio decision register](https://github.com/Lazurio/LazurioPlatform/blob/main/docs/decision-register.md), which records this exception in its paragraph "Pages hold no power" ([Lazurio/LazurioPlatform#988](https://github.com/Lazurio/LazurioPlatform/pull/988)), and its addendum of 2026-11-15 on `lazurio.app` and the window ([Lazurio/LazurioPlatform#1007](https://github.com/Lazurio/LazurioPlatform/pull/1007));
  - [ADR 0001](0001-technological-foundation.md), whose point 4 this amends.

## Context

A remote view shows the web Lazurio and nothing else, and every other address goes to the system's browser (decision 0248). Until now, the web Lazurio meant `lazurio.io` and its subdomains. The first Environment reached through the app's tailnet node showed that this is not enough:

- the Environment sends a person who is not signed in to Lazurio Auth on `auth.lazurio.ai`;
- Lazurio Auth signs in with GitHub;
- when GitHub does not know the person yet, it shows its own sign-in pages on `github.com`.

The Environment's session cookie must end up in the remote view's own session, so this sign-in cannot move to the system's browser. The Dashboard (`dashboard.lazurio.ai`), the Organization's overview, is a page of Lazurio as well.

Launchpad connects Integrations that are not on its list yet through Composio's dashboard (`dashboard.composio.dev`). The connection itself goes on to the provider of each app (Google, Microsoft, Slack and others).

## Decision

1. **Lazurio's pages:** `lazurio.io` with its subdomains, `lazurio.app` with its subdomains, plus exactly `auth.lazurio.ai` and `dashboard.lazurio.ai`, all over HTTPS without credentials. No other name on `lazurio.ai` is one, and neither are look-alikes.
   - `lazurio.app` carries an Organization's production applications, `<application>.<organization>.lazurio.app` (decision 0239). They open in the app (decision 0248, addendum 2026-11-15), and its window shows them in a tab without a frame, because they are not an Environment. Before this amendment the app sent them to the system's browser.
2. **GitHub's sign-in pages, only inside a sign-in.**
   - A sign-in exists only where Lazurio Auth (`auth.lazurio.ai`, default port) actually answered. That covers two cases: a main-frame navigation that Auth's server redirected, and a page that such a navigation showed.
   - A navigation to Lazurio Auth that is refused, cancelled, replaced, answered without a page (a 204) or ends on an error page starts nothing.
   - The sign-in ends when the main frame shows any other page.
   - During it, and only in the main frame, the view may also show `https://github.com` at `/login`, `/login/…`, `/session` and `/sessions/…`: the form, its POST, two-factor, passkeys, device checks and the OAuth authorization.
   - Every other GitHub page goes to the system's browser, as before, and so does every window that a GitHub page opens.
   - Once a sign-in ends, the view forgets its history, so no page of the sign-in comes back through `history.back()`.
3. **Composio and other services stay in the system's browser.** That covers connecting an Integration and the sign-in pages of its provider.
   - The person is already signed in to these services there.
   - Providers such as Google refuse sign-ins in embedded browsers.
   - The connection is kept at the service, not in the app's session, so the Launchpad shows it once the person returns.
   - A direct sign-in of an Integration returns through the app (ADR 0001 point 4, [LazurioPlatform#1633](https://github.com/Lazurio/LazurioPlatform/issues/1633)). The page of the Environment navigates to `/api/integrations/app-return?session=…` on its own origin after the person's click. The app stops that navigation, holds a loopback port for ten minutes at most, opens the service in the system's browser and delivers its answer once to that Environment, from the main process and in the window's session (`IntegrationSignIn.ts`). The page gets no IPC, address, state or code. Leaving the page, closing the tab or a change of the account ends it.
   - On a phone a direct sign-in of an Integration returns through the app as on a computer, in the system's window over the app ([ADR 0010](0010-phone-app.md), point 5).
4. **The window takes the sign-in over from the app** (the product owner, 2026-12-05: „Přihlášení v okně Lazurio App: Nápovědu nepřidávat a hned postavit opravu, při které okno převezme přihlášení z prohlížeče jedním dotazem; stavět po společné zkoušce na zkušebním stroji a na Windows. Ano.“; 2026-12-27: one sign-in is the first work on the app).
   - Once the app's own client is signed in (ADR 0008, point 7), and at each start while it stays signed in, the main process sends one `POST` to Lazurio Auth's `lazurio-session-handover/session` in the window's partition (`WindowSignIn.ts`).
   - It carries a token of exactly the scope `lazurio-session-handover`, with no body, no query and no `Origin`. Auth answers `204` with its login cookies for the same session, so the window's pages sign in through it as before, without a new or stronger session.
   - **The app asks for the scope only when Lazurio Auth names it** (`scopes_supported` in its discovery). Keycloak refuses a whole sign-in that asks for a scope the client does not have (`invalid_scope`). When Auth names the scope and still refuses it, that sign-in fails and the next one in the same run goes without it. Without the scope nothing below happens, and the app and the window sign in and out separately, as in ADR 0008, point 7.
   - Auth's login cookie lasts only while the app runs, so a restart loses it and the next start hands it over again. An answer other than `204`, or none within 5 seconds, changes nothing in the window: the pages sign in as before. After a `401` the strip's label offers the account's sign-in; nothing opens by itself. After a `503` the app tries once more a minute later, unless the window was signed in meanwhile, and a page that waits at Auth's sign-in then goes to the window's first page.
   - A page of the window that reaches Auth's sign-in without the cookie waits for one hand-over, once per visit, and then goes on. The page is never refused. It gets there by a redirect, whose cookies Chromium reads before the app may hold the request, so after the hand-over the request starts anew at the same address. A page that comes within 5 seconds after a hand-over that failed does not wait for another one, so a start never waits twice.
   - **Another account's sign-in without a sign-out empties the window first**, as a sign-out does: the pages have cookies of their own, which would keep them signed in as the account before. The same account's new sign-in keeps the window.
   - **A sign-out signs out the app and the window it signed in, and the browser stays signed in** (the coordinator of Lazurio App, 2026-12-05): the person opened the browser's session by their own sign-in, and the app only took it over. The app revokes its refresh token and takes every cookie out of the window's partition. That removal is required, not tidying: the session lives on for the browser, and an old cookie would sign the window in again with `prompt=none`. When a cookie stays, the partition's whole storage goes. A mark in `userData`, with no token in it, remembers that the window holds the app's sign-in, so a removal that failed or that a quit cut off runs at the next start, before the window loads anything. **When the storage stays too, the window opens nothing**: every request of its partition is cancelled, its pages end, and the app's own page says why and offers to try again. That holds after a sign-out, at a start and before another account's hand-over, until a removal works. A window the app never signed in keeps its own sign-in. A sign-out everywhere stays the browser's sign-out.
   - The window gets no help text about any of this.
   - The phone apps do the same in their own way ([ADR 0010](0010-phone-app.md), point 5).

## Consequences

- Navigation's rules (`apps/desktop/src/main/Navigation.ts`) stay pure and carry the whole sign-in as a unit test, with every look-alike case.
- The guard (`Hardening.ts`) keeps two facts per view, both in Navigation's pure `step`:
  - the page its main frame shows;
  - the navigation under way, from its start through its redirects.
- Electron 44 reports nothing when a navigation ends without a page (`DidFinishNavigation` returns early for one that did not commit), so a navigation's state lives only until the next navigation starts. Every navigation starts with `did-start-navigation`, which Electron reports before `will-frame-navigate`.
- An end-to-end test runs the sign-in in Electron against a local HTTPS server that plays the Environment, Lazurio Auth and GitHub. It includes the failed and the cancelled navigation to Auth.
- Still open, and not part of this decision:
  - GitHub passkeys in Electron, which plan LZD-0017 verifies;
  - showing the person which site they are signing in to, since the window has no address bar (the window's prototype);
  - a way to reload a page after returning from the system's browser.
