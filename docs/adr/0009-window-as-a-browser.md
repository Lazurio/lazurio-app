# 0009 — The window is a full browser

- **Status:** accepted; the code follows in rounds (below), and until a round is merged the app behaves as before
- **Decided:** 2026-12-05 by Matěj Suchánek ([HumanAndMachine-ai/Machines#1825](https://github.com/HumanAndMachine-ai/Machines/issues/1825#issuecomment-7446722595), section 3): „vlastní pravidlo, že okno odmítá všechna oprávnění pojďme vyhodit. Pojďme vyhodit všechno, co nám znemožňuje udělat z Lazurio aplikace plnohodnotný prohlížeč.“
- **Related:**
  - [ADR 0001](0001-technological-foundation.md) point 4 and [ADR 0002](0002-sign-in-pages.md), which this amends;
  - decision 0248 of the [Lazurio decision register](https://github.com/Lazurio/LazurioPlatform/blob/main/docs/decision-register.md), whose paragraph "Pages hold no power" says the same as ADR 0001 point 4 and needs the same change in its own repository;
  - the measurement of what a page gets in the window on macOS, Windows and Linux (`apps/desktop/e2e/browser-parity.e2e.test.ts`, Lazurio/lazurio-app#239).

## Context

Until now the window showed the web Lazurio and nothing else. Every permission was refused, apart from writing to the clipboard after a person's click. Every address outside Lazurio went to the system's browser, and so did every window a page opened, apart from tabs of Lazurio. The measurement of 2026-12-05 showed what that costs a module of an Organization:

- no microphone, camera, notifications, geolocation, MIDI or devices;
- no fullscreen;
- `window.print()` gets no answer;
- no passkey;
- no sign-in of a third party in the window.

Matěj wants Lazurio App to become a full browser:

- a page asks for a permission and the person decides, as in Chromium;
- tabs of other websites open in the window;
- later, extensions of Google Chrome and Lazurio's agent working in the tabs.

## Decision

1. **The window behaves as Chromium.**
   - A permission that a page asks for (microphone, camera, notifications, geolocation, MIDI, clipboard reading and the like) is decided by the person, through a prompt at the tab.
   - The answer is kept per origin and can be revoked.
   - A device (Bluetooth, USB, HID, serial) is chosen by the person in a chooser, as in Chromium. Without a choice a page gets no device.
   - Sharing the screen goes through the system's picker, as in Chromium.
   - Printing, fullscreen, drag and drop, downloads and file uploads work as in Chromium.
2. **Websites outside Lazurio open in the window's tabs.** A link, `window.open` and a tab the person opens may show any HTTPS website. The system's browser stays one choice the person may make, not a rule.
3. **The window's own prohibitions that stand in the way of a browser are withdrawn** (the list below). They go when the round that replaces them is merged, not before.

### Conditions, not prohibitions

These stay, because they keep the Organization's network and the app safe while any website can be open beside it:

- **A website outside Lazurio runs in a partition of its own.** That partition has no proxy into an Organization's tailnet and no cookie of Lazurio, the Environments or the modules. A page from the internet can neither reach a module in the tailnet nor ride on the person's sessions.
  - A tab of Lazurio that a sign-in takes to a third party's sign-in page keeps that page in its own partition only for the sign-in: from a redirect that Lazurio's page started until the tab is back on Lazurio, as ADR 0002 point 2 does for GitHub today.
  - What exactly ends such a sign-in is settled with tests in the round of the separate partition.
- **Permissions are decided per origin and per partition.** A permission given to a module never carries over to a website, and the other way round.
- **Agent Desktop and its switches stay in the app's native window** ([ADR 0006](0006-agent-desktop.md)). Its local windows keep their strict content security policy and alone get the preload bridge. No web page gets the preload or Node.
- **Everything else of ADR 0001 point 4 stays:**
  - a view's sandbox and context isolation;
  - no `<webview>`;
  - no address with credentials;
  - the Electron Fuses read back from the built app.

### Prohibitions withdrawn

| Where                              | Today                                                                                        | After                                                                                                                                                           |
| ---------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADR 0001 point 4                   | "Every permission is refused"; the clipboard alone is an exception                           | The person decides at a prompt, kept per origin, revocable (point 1)                                                                                            |
| ADR 0001 point 4                   | "No page opens a window"; only a tab of Lazurio                                              | A page opens tabs and pop-ups as in Chromium; an OAuth pop-up keeps its `opener`                                                                                |
| ADR 0001 point 4, ADR 0002 point 1 | Addresses outside Lazurio go to the system's browser                                         | They open in a tab, in the partition of websites (condition 1)                                                                                                  |
| ADR 0001 point 4                   | Every frame of a view loads only addresses of its kind                                       | A page of Lazurio may embed a frame of another site; a top-level website still gets its own partition                                                           |
| ADR 0002 point 2                   | GitHub's sign-in pages only inside a sign-in, all other GitHub pages to the system's browser | GitHub is a website in a tab; the sign-in rule stays only as the way a tab of Lazurio keeps a sign-in in its partition (condition 1)                            |
| ADR 0002 point 3                   | Composio and providers' sign-ins stay in the system's browser                                | They open in tabs. Google refuses sign-ins in embedded browsers, so its sign-in may still need the system's browser: a limit of Electron, not a rule of the app |
| `Hardening.ts`                     | `setDevicePermissionHandler(() => false)` and an empty `setDisplayMediaRequestHandler`       | The chooser and the prompt of point 1                                                                                                                           |
| `PagePermissions.ts`               | The microphone's icon at the tab says only that it was refused                               | It becomes the prompt's place at the tab                                                                                                                        |

[ADR 0008](0008-tailnets-from-a-directory.md) points 2 and 7 sign a node and the app's own client in in the system's browser. That is no obstacle to a browser. It may move into the window later, and it does not move with this decision.

## Consequences

- **Rounds, in this order:**
  1. the prompt for the microphone, camera, notifications and geolocation;
  2. the device chooser;
  3. printing, fullscreen, drag and drop;
  4. the partition of websites with the tabs outside Lazurio.

  Each round has its own pull request and end-to-end tests on macOS and Windows. The prompt and the chooser are visible elements: Lazurio's prototype checks their look as one frame, "as in Chromium".

- **The measurement is the check.** `browser-parity.e2e.test.ts` shows each row move from "refused" to what Chromium gives.
- **Extensions of Chrome and the agent working in tabs** are the next goal. How (Electron's `session.loadExtension`, a fork, or the system's Chrome over CDP) is weighed separately, as "app: parita v2" in HumanAndMachine-ai/Machines#1825, and it is not part of this decision.
- **Known today, not changed here:** every Organization's tailnet shares the remote partition (`persist:lazurio-remote`) and its proxy. Separate partitions per Organization are a question of their own.
