# 0010 — The phone app: two small native apps around the web chat

- **Status:** proposed. The product owner decided on 2026-12-27 the technology (Swift and Kotlin), the place (`apps/mobile` in this repository), that the app is built only after the trial on real phones passes, one sign-in built before the other work on the app (point 5), standard browser functions with permissions asked once per application (point 4), and notifications through Lazurio without names (point 8). The other points are this ADR's proposal and take effect when it is merged. It authorizes no release.
- **Related:** decisions 0240, 0241 (amendment of 2026-12-20, points 3 to 6), 0246, 0248 and 0252 of the [Lazurio decision register](https://github.com/Lazurio/LazurioPlatform/blob/main/docs/decision-register.md), [ADR 0001](0001-technological-foundation.md), [ADR 0002](0002-sign-in-pages.md), [ADR 0003](0003-node-state-sealed.md), [ADR 0005](0005-installers-updates-and-channels.md), [ADR 0008](0008-tailnets-from-a-directory.md)

## Context

A person on an iPhone, an iPad or an Android device is to work in the same web chat as on a computer, over the app's own connection, without the Tailscale app and without a VPN. Decision 0241 left the technology to a separate assignment. An iPhone lets no app start a child process, and both systems suspend an app that is not in front, so the desktop app cannot simply be rebuilt.

The web draws the chat, the choice of Environment and every other screen of Lazurio. What stays native is small: connecting, signing in, waiting for approval, the state without a connection, permissions and files. The part that decides whether the app works at all is the network under the web view.

## Decision

1. **Two native apps, no shared UI framework.** Swift with `WKWebView` for iPhone and iPad (iOS 17 or later, 0246, which is also the first with a proxy for one web view), Kotlin with `WebView` for Android. This is a deviation from ADR 0001, point 1 (three languages) and point 2 (one TypeScript toolchain), for `apps/mobile` only. The desktop app keeps ADR 0001 unchanged.
2. **The place is `apps/mobile/ios` and `apps/mobile/android`,** with version numbers and checks of their own. A change of the phone app never causes a release of the desktop app.
3. **The network part is `helpers/tailnet`, built as a library.** The nodes, the proxy, the sealed state and the protocol of `proto/` are the same code.
   - The library adds files with a build tag of its own to the same package. Existing files and the protocol change only when the desktop app needs it too. The desktop helper built before and after such a change must be byte for byte the same.
   - The library's entry calls `checkBuild(missingOmissions())` before anything else and starts nothing when it fails, as `main()` does. It never calls `closeInheritedFDs()`, which would close the app's own descriptors.
   - On Android, apps may not read the network's interfaces, so the app tells the library its networks and each change of them.
   - The proxy keeps its port and its password for as long as the app runs. After the app returns to the front, it checks that the proxy still listens, opens it again on the same port when it does not, and tells the nodes to renew their connections.
   - The app is responsible for how soon the connection is ready again and makes that time as short as it can. How soon the chat then loads its data belongs to the chat (upstream T3 Code). The two times are measured separately. When the connection is ready, the app may raise the browser's own events in the page (such as `online`), so that the chat does not wait for its next attempt.
   - The state key is sealed by the Keychain or the Android Keystore, for this device only, and is left out of backups (ADR 0003).
   - There is no VPN, no inbound access and no proxy for other apps (0246).
4. **Lazurio's pages work as in a browser, and only they do.** The person uses the chat and the Organization's applications with everything a phone's browser offers. ADR 0002 applies, and the requirements of ADR 0001, point 4, hold for each function.
   - **Functions.** Choosing, uploading and downloading files (also `blob:` and `data:`), clipboard, microphone, camera, location, full screen, media, printing and passkeys. They go through the web view's standard functions. What the system does not allow in a web view is listed with its reason.
   - **Permissions.** Files that the person picks or saves need no question from the app. Microphone, camera and location are asked once for each application, remembered, and can be taken back. The system's own question comes on top. A decision belongs to the account, the exact origin and the function.
   - **Passkeys** need the sign-in domain to name this app in a file that Apple and Google read from the public internet. They are tried separately before anything depends on them.
   - A foreign page or frame gets no function and does not open in the app. What may open is decided natively, in one table of cases shared with `Navigation.ts` and tested in TypeScript, Swift and Kotlin. It covers links, forms, redirects, frames and new windows.
   - There is no bridge of our own between a page and the app: no script interface, no messages, no injected object. A standard function needs none.
   - **No other app gets the proxy's password.** On Android a web view asks for it without naming the port, so a page must not reach the phone's own loopback addresses. A test with a foreign server on the loopback proves it.
   - **No permanent native strip.** The web shows whose Environment it is, on the phone as on the computer (0248, amended 2026-12-21). The app draws only sign-in, waiting for approval, the state without a connection and errors. While it shows another site's page, which happens only during a sign-in, it names the site. The trial app keeps a strip, because it leads to the result of the measurement.
5. **One sign-in.** The person signs in once, and the app's connection and its pages both follow from it. On the phone the sign-in runs in the system's own window over the app, never in a web view of ours (RFC 8252). The product owner wants it early on the desktop and on the phone, so that fewer people have to move from two sign-ins to one, and decided to build it before the other work on the app ([#339](https://github.com/Lazurio/lazurio-app/issues/339), [#240](https://github.com/Lazurio/lazurio-app/pull/240)). The trial app does it.
   - **The app's client first, the networks second.** The app's own client (`lazurio-app`) signs in with Lazurio Auth and returns to a loopback address, on the port of the app's proxy. That needs no network. The window closes, the app reads which networks the account has (below) and registers its device in each by itself.
   - **A page never shows a sign-in's form.** When it asks Lazurio Auth, the app answers with the hand-over of ADR 0002, point 4. Without a session it offers the window, which the person opens. Google, Apple, a company's own sign-in and passkeys therefore work wherever they work in the system's browser, and the app knows no provider by name. Only when Lazurio Auth does not offer the hand-over do the pages keep their own forms.
   - **The window shares the browser's session**, so it is never an ephemeral one, and on Android it is a Custom Tab of the person's own browser.
   - **The app registers its own device** (proposed 2026-12-30). ADR 0011 holds for a phone too: only its own node, without a tap only in the run that found no state of the node, every address checked, Lazurio Auth asked for its switch right before each registration, a success only with the app's own 200 and a node that runs. The rules are one table of cases (`packages/shared/registration/phone-cases.json`), and the code is one for both phones, in the library (`helpers/tailnet/mobile_registration.go`). A phone differs in this:
     - **The library does it, and it holds the session.** On a computer the helper gets no token (ADR 0011, point 10). A phone's library has kept the sealed session since the one sign-in, in the same process as the app, so nothing new holds a secret.
     - **Only while the app is in front.** When the app leaves the front before the confirmation went out, the registration breaks off, and goes on after the return with the same permission. After a return the app reads the node's state before anything else, and the safety net of a return (point 3) starts no node anew during a registration.
     - **The window closes after the sign-in, and no page of a control server opens by itself.** When Lazurio Auth has the switch off, or the app's own way failed, the person opens that page by a button, for the network of the Environment they look at. Until 2027-01-02 the sign-in's window went on to it alone, which works for one network only.
     - **A registration that expired is no refusal.** It lives for 15 minutes, and a person may take longer over the first sign-in. The node then asks for a new one.
     - **A tap also signs in** whoever has no session any more.
     - **The device's name, comparison code and address** show where the app says that the Environment does not answer yet. The app draws no list of networks, so it never says "connected". It knows no name of the account, so it shows none; when it cannot tell whose account confirmed the device, it says so and offers to start over.
     - **To remove:** the trial takes a missing switch as allowed until Lazurio Auth has it on. That is one file with the trial's own build tag (`mobile_registration_trial.go`), which no other build can hold.
   - **The networks are those of the person's account** (proposed 2027-01-02, [ADR 0008](0008-tailnets-from-a-directory.md), points 2 and 6, on a phone). No list is built into the app, in no build. The library reads the directory at Lazurio Auth, runs a node for each network and keeps them in one place for both phones (`helpers/tailnet/mobile_networks.go`, `mobile_directory.go`).
     - **The list is taken whole or not at all.** The rules are the computer's: only control servers and domains below `lazurio.io` and `lazurio.ai`, each network once, and the control server's own suffix where the directory names no domain. One wrong entry refuses the whole answer. So do two networks whose domains overlap, because the app never picks one. A refused, incomplete or missing answer joins nothing, removes nothing, and the last complete list holds. A complete list without networks says that the account has none.
     - **It is read** after the sign-in, at the start, when the person comes to the Overview or to a page in no known network, and after an absence of ten minutes or more.
     - **Each network has its own** registration, permission, state key, folder and cookie store. A failure of one never covers a page in another: the screen in a page's place speaks only of the network that page is in. One tap on "Connect" serves every network that waits (ADR 0011).
     - **A network that comes later joins by itself,** as ADR 0011 allows a node without any state, and a short message says so. A network that leaves the list loses its node at once. Its key and state stay, so the same device, with its approval, comes back with the network.
     - **Whose they are.** What ends with an account follows ADR 0003, point 5: a session that ends by itself stops the nodes and removes nothing; another account's sign-in removes every node, key and list of the one before, before its own session counts.
     - **A device the Admin disconnected** comes back only by the person's tap, in its network alone.
     - **All networks run at once** rather than each on its first use. Measured with one, three and five networks: the connection returned as fast, and a network cost 2 to 3 MB ([README](../../apps/mobile/README.md), "Several networks").
     - **Whoever has the app already** keeps the device and its approval: the library reads from the node's sealed state which control server it belongs to and takes it over as the account's. When the list then lacks that network, its node goes as any other.
     - **Different from the computer:** there is no policy of IT and no setting of the person's own (ADR 0008, point 6) as another source, and a phone shows no list of networks.
   - **Another account empties the web view first**, as on the desktop, and the refresh token is sealed with the app's key (ADR 0003).
   - **Left out for now:** a sign-out in the app. A sign-out on a page ends the session for the app, too, and the next page offers the window. An answer 503 is not tried again by a timer; the person's return or tap does it. The devices of an account before stay registered until an Admin removes them.
6. **Real phones first.** A trial app with the identity `io.lazurio.app.trial` measures how the chat's connection returns after sleep, a change of network and the end of the app's process, and how it ends after access is removed (0252, 300 seconds). Limits are written down before the measurement. If the trial fails, building stops and another network path goes to a decision. Another UI framework would not solve it.
   - The trial app measures by itself. Its report holds no addresses, names of hosts, accounts, keys or content.
   - Nothing connects to a person's own phone (0240).
7. **Releases.** The identity is `io.lazurio.app`. The trial has its own identity and its own key, and neither ever becomes the real one.
   - iPhone builds go through TestFlight. An upload runs from a GitHub Environment with a required reviewer, as in ADR 0005.
   - Who holds Android's app signing key is decided before the first build that people keep, because it can never change afterwards.
   - A release, a store, turning on notifications and each upload have their own approval.
8. **Notifications without names, through Lazurio.** Lazurio's own service sends them, never T3 Connect. The phone shows that an agent is waiting, and a tap opens the thread. No name of a project or thread and no content passes through Lazurio, Apple or Google. The message carries only a reference that means nothing outside Lazurio. The service does not exist yet and is a stage of its own.
9. **Supply chain.** ADR 0001, point 5, applies: exact versions, verified checksums, nothing younger than seven days, actions pinned to commits.

## Not part of it

A native chat or thread list, a native choice of Environment, work offline, Agent Desktop (an iPhone cannot be operated by an Environment, 0240), extensions of mobile browsers, and a background service.

## Alternatives considered

- **Expo and React Native.** It would add a framework with its upgrades for a handful of screens, and the network and the web view would still be written in Swift and Kotlin. The common web view component (`react-native-webview` 14.0.1) sets no proxy on an iPhone, answers a proxy's password request without checking who asks, and opens a page when its rule does not answer within 250 ms. It becomes the better choice if large parts of the app are to be native.
- **T3 Code's mobile app.** It is a second, native chat. Decision 0241 wants the same web chat as on the computer.
- **The Tailscale app and a browser.** It works for technical people (0241, amendment of 2026-12-20, point 5) and stays optional.
- **A repository of its own.** The network part and the rules for pages are shared with the desktop app, so a second repository would add releases of a shared library without a benefit.

## Consequences

- The repository gets two more languages and their tools (Xcode, Gradle, the Android NDK), only below `apps/mobile`.
- Two implementations of a small shell and of one table of rules have to stay equal. The shared cases hold them together.
- The library's files live in `helpers/tailnet`, so a change there runs the desktop app's checks as well.
