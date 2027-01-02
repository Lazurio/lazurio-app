# 0011 — The app registers its own device in the person's networks

- **Status:** proposed
- **Where it is built:** the phones have it, with the differences in [ADR 0010](0010-phone-app.md), point 5. The desktop's part, whose files and tests are named below, is [#371](https://github.com/Lazurio/lazurio-app/pull/371) and is not merged yet.
- **Proposed:** 2026-12-29
- **Related:** [ADR 0002](0002-sign-in-pages.md) (the window's sign-in from the app's), [ADR 0003](0003-node-state-sealed.md) (sealed node state), [ADR 0008](0008-tailnets-from-a-directory.md) (which networks the app joins)

## Context

A person signs in to the app once. Until now each of their networks then opened a page of its control server (Headscale) in the system's browser, in a look that is not Lazurio's, with a button the person had to press there. A new device of a person with three Organizations met three such pages. The page also said "connected" of a device an Admin had yet to approve.

The app holds everything that page needs: the address its own node got, and an account Lazurio Auth can sign the page in with. It can finish the registration itself. What the page gave besides was a pause in which the person could refuse a device they do not know. The rules below replace that pause.

## Decision

1. **The app finishes the registration of its own node, and of no other.** The address comes only from the helper that runs the node, never from a page, a link or the clipboard. The app hands its sign-in to a cookie store of its own, opens the node's page at its control server, follows the redirect to Lazurio Auth and back, and sends the page's confirmation. It follows no redirect by itself. Before each request it checks the whole address:
   - the node's page is `https://<its control server>/register/hskey-authreq-<24 characters>`, with nothing before or after. `/auth/<id>` on the same host approves an SSH check and is refused;
   - the control server may send the app only to Lazurio Auth's own authorization endpoint, with a return to this same control server, no parameter twice, and none that would replace the checked ones;
   - Lazurio Auth may send it back only to that return, with the same `state`;
   - the confirmation is only that of the id it started with, and its cookie has to be the only one of its name, set by exactly this host for exactly this path.
2. **Without a click only in the run whose start found no state of the node at all.** The helper says so in its reply to the start. The permission lives in memory. It ends for good as the confirmation goes out, the node runs, the address leaves the app (copied or opened in the browser), or the account signs out.
   - **Everything else waits for the person's click**: a node that expired, one an Admin removed, one restored from a backup or taken over from an older version, and one whose app ended in the middle. A device an Admin disconnected therefore never comes back by itself.
   - One click serves every waiting network and allows for 10 minutes of the computer's clock, so a sleep counts. A clock set back ends it.
   - An answer the app does not take ends the permission too. An answer that never came does not, and neither does a sign-in Lazurio Auth no longer takes: a new sign-in goes on with it.
   - The control server forgets a registration after 15 minutes, which a person's sign-in or a sleep of the computer may outlast. Its page then answers 410 before anything was confirmed. The permission stays, and the app goes on with the node's next address; the forgotten one is never used nor given out again.
3. **Lazurio Auth decides right before each registration.** The app reads the person's list of networks anew each time, also where IT's policy or the person's own setting names the networks. The network has to be in it once, with the same control server. The same answer carries the switch: `"appRegistration": true` beside `networks`. Only the literal `true` allows it; a missing key or any other value forbids it, in released builds too. While it is off, or the list does not name the network, the browser is the way.
   - **To remove:** a nightly build takes the missing key as allowed until Lazurio Auth has the switch on (`missingAllowed` in `RegistrationSwitch.ts`).
4. **A cookie store for each network**, in memory only, emptied before and after each registration. A registration does not start in a store that is not empty. No server of one network can set a cookie for another, and the window's own store is untouched.
5. **A success is only a 200 to the app's own confirmation and a node that runs.** Right before the confirmation the app checks once more that the address is the node's newest, the permission holds and the same account is signed in.
   - When the node runs without that 200, the app cannot tell whose account confirmed it. It says so and offers "Start over", which removes the node's key and state at the next start and makes a new node.
6. **The app's restarts wait while it may register without a click,** at most 2 minutes for each permission. A changed list of networks would otherwise restart the app in the middle and cost the person a click. An update that installs by itself waits too.
7. **The person and the Admin compare the device.** The network's detail shows the node's name, its IPv4 address and a comparison code, before the approval and after it. The code is made from the current node key alone, by the same rule as on the Admin's page: the first 40 bits of SHA-256 over `lazurio-device-code-v1:` and the 32 bytes of the key, in Crockford's base 32, as `XXXX-XXXX`.
8. **The words claim only what the app knows.** A node that runs is "in the network, access not verified", a new one and one that had a state alike. The app cannot see an approval: an approved device whose Environment does not run looks the same as one that still waits. It therefore never says that a device waits for approval or is not approved.
   - In the Environment's place it says that the device is in the network, that a new device needs the Organization's Admin first, and that the Environment opens by itself once the device is approved and the Environment is running. In a personal network it names Lazurio's operator, not an Organization's Admin.
   - "Connected" comes only once something of the network answered this device in this run, with this key: the app asks the page's host once after it shows a page of the network. It means that the host answered, not that an Admin approved the device: until [#367](https://github.com/Lazurio/lazurio-app/issues/367) is fixed, the answer may come over another VPN of the computer.
   - Saying "waits", "approved" or "refused" needs a report from the Organization's server of the person's own devices, with the time it was made. There is none yet. An old or missing report means that the app does not know.
9. **The browser is the last way out.** "Open in the browser" shows once the app's own try failed or is not allowed, and never opens by itself.
10. **No secret leaves the main process.** The helper gets no token. No address, code, cookie or token goes to a log or to disk; the log's redaction also covers a control server's registration ids.

## Consequences

- A person with a new device signs in once and joins all their networks. An Admin still approves each device. Until then it reaches nothing.
- The app depends on three paths of Headscale (`/register/<id>`, `/oidc/callback`, `/register/confirm/<id>`) and one cookie's name, which Headscale does not promise to keep. An answer of another form is refused and leaves the browser. `device-registration-headscale.e2e.test.ts` runs the whole way against a real Headscale; it is measured with 0.29.9 and has to pass with a new version before a network moves to it.
- The person no longer sees the device before it joins, only right after. An Admin who approves by the device's name alone could take a stranger's device of the same name, so they compare the code.
- An app that ends before the confirmation asks for one click at the next start.
- A node starts from the network map it kept on disk and runs before its control server has answered. The helper therefore reports a node the server refuses as one that waits for a sign-in, though it still has a map.
- A click does not protect against malware in the computer or against a control server somebody took over.

## Alternatives considered

| Alternative                               | Why not                                                                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| A key from a service that adds the device | The key works for any machine: who takes it adds their own under the person's account. It also cannot add the first device of a new person. |
| One click for everybody                   | Simpler, and the state to fall back to. It asks a person who has just signed in on a new device for a click that tells the app nothing new. |
| The page in a window of the app           | The same page in the same look, and it would need the window to open a control server's page.                                               |
