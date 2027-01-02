# 0010 — The phone app: two small native apps around the web chat

- **Status:** proposed. The product owner decided on 2026-12-27 the technology (Swift and Kotlin), the place (`apps/mobile` in this repository), that the app is built only after the trial on real phones passes, one sign-in as the goal and built before the other work on the app, with two accepted in the first version (point 5), standard browser functions with permissions asked once per application (point 4), and notifications through Lazurio without names (point 8). The other points are this ADR's proposal and take effect when it is merged. It authorizes no release.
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
   - So the library also opens the proxy on a port and with a password it is given. `StartProxy` makes both itself at every start today. When the proxy came back on its old port, the page recovered by itself in 42 of 42 attempts; on another port it stayed dead until the app set the new one ([trial](../../proofs/phone-connection/README.md#what-was-measured)).
   - After each return the app opens one connection through the proxy. When none succeeds within about 10 seconds, it starts the node anew, on the same port and with the same password. A node stuck after a long sleep did not recover from a network event or from new sockets, only from a new start of the app ([trial](../../proofs/phone-connection/README.md#the-long-sleep-on-ios-found-explained-and-what-cures-it)). Starting only the node is enough: measured on Linux with the limit of 64 packet buffers, the page came back after 7 of 7 stuck nodes, about 14 to 16 seconds after waking; without the new start none of 9 did. On a real iPhone it is still to be tried.
   - The library turns off RACK, a way of finding lost packets, with tailscale's own switch (`TS_NETSTACK_ENABLE_RACK=false`). This version of tailscale turns it on with an error of gVisor's: of 3,179 transfers of 3 MB, 19 took more than a second, the longest 91 seconds; without it none of 4,447 took more than 0.4 seconds ([#366](https://github.com/Lazurio/lazurio-app/issues/366)).
   - On iOS the app does not ship the library's limit of 64 packet buffers (`wgengine/wgcfg/mem_ios.go`). The limit is meant for network extensions, and this node runs in the app itself. With it the page stayed away after 9 of 22 sleeps of about 15 minutes; with 4,096 buffers it came back after 9 of 9 (the same trial). `tsnet` has no setting for it, so the app is built with a changed copy of this one file, and the build fails when the original's checksum changes.
   - Where the node runs in a process of its own on Android, as in the trial, the app watches that process and starts it again when it ends. A node inside the app's process ends with the app.
   - The app is responsible for how soon the connection is ready again and makes that time as short as it can. How soon the chat then loads its data belongs to the chat (upstream T3 Code). The two times are measured separately. When the connection is ready, the app may raise the browser's own events in the page, so that the chat does not wait for its next attempt. `visibilitychange` worked in the trial; `online` alone is not enough, because the chat ignores it while it believes it is online.
   - The state key is sealed by the Keychain or the Android Keystore, for this device only, and is left out of backups (ADR 0003).
   - There is no VPN, no inbound access and no proxy for other apps (0246).
4. **Lazurio's pages work as in a browser, and only they do.** The person uses the chat and the Organization's applications with everything a phone's browser offers. ADR 0002 applies, and the requirements of ADR 0001, point 4, hold for each function.
   - **Functions.** Choosing, uploading and downloading files (also `blob:` and `data:`), clipboard, microphone, camera, location, full screen, media, printing and passkeys. They go through the web view's standard functions. What the system does not allow in a web view is listed with its reason.
   - **Permissions.** Files that the person picks or saves need no question from the app. Microphone, camera and location are asked once for each application, remembered, and can be taken back. The system's own question comes on top. A decision belongs to the account, the exact origin and the function.
   - **Passkeys** need the sign-in domain to name this app in a file that Apple and Google read from the public internet. They are tried separately before anything depends on them.
   - A foreign page or frame gets no function and does not open in the app. What may open is decided natively, in one table of cases shared with `Navigation.ts` and tested in TypeScript, Swift and Kotlin. It covers links, forms, redirects, frames and new windows.
   - There is no bridge of our own between a page and the app: no script interface, no messages, no injected object. A standard function needs none.
   - **On Android each page of Lazurio gets one content policy from the app** before its first script runs. Android's web view does not tell the app of a server's redirect of a form (307 and 308) or of a frame before the request has left, but it holds to such a policy. The policy only forbids: frames and forms stay in Lazurio, and a sign-in's form may go on at GitHub. It is no bridge, as it gives the page nothing and takes nothing from it.
   - **No other app gets the proxy's password.** On Android a web view asks for it without naming the port, so a page must not reach the phone's own loopback addresses. A test with a foreign server on the loopback proves it.
   - **No permanent native strip.** The web shows whose Environment it is, on the phone as on the computer (0248, amended 2026-12-21). The app draws only sign-in, waiting for approval, the state without a connection and errors. While it shows another site's page, which happens only during a sign-in, it names the site. The trial app keeps a strip, because it leads to the result of the measurement.
5. **One sign-in is the goal.** The person signs in once, and the app's connection and its pages both follow from it. On the phone the sign-in runs in the system's own window over the app, never in a web view of ours (RFC 8252). The product owner decided the goal and wants it early on the desktop and on the phone, so that fewer people have to move from two sign-ins to one. They accept two sign-ins in the first version. On the same day they also decided to build it before the other work on the app ([#339](https://github.com/Lazurio/lazurio-app/issues/339), [#240](https://github.com/Lazurio/lazurio-app/pull/240)). The trial app uses the two sign-ins of ADR 0008, point 7.
6. **Real phones first.** A trial app with the identity `io.lazurio.app.trial` measures how the chat's connection returns after sleep, a change of network and the end of the app's process, and how it ends after access is removed (0252, 300 seconds). Limits are written down before the measurement. If the trial fails, building stops and another network path goes to a decision. Another UI framework would not solve it.
   - The trial app measures by itself. Its report holds no addresses, names of hosts, accounts, keys or content.
   - Nothing connects to a person's own phone (0240).
7. **Releases.** The identity is `io.lazurio.app`. The trial has its own identity and its own key, and neither ever becomes the real one.
   - iPhone builds go through TestFlight. An upload runs from a GitHub Environment with a required reviewer, as in ADR 0005.
   - Who holds Android's app signing key is decided before the first build that people keep, because it can never change afterwards.
   - A release, a store, turning on notifications and each upload have their own approval.
8. **Notifications without names, through Lazurio.** In the background no message reaches the page on either system ([trial](../../proofs/phone-connection/README.md#what-explains-the-numbers)), so a notification cannot come over the chat's own connection. Lazurio's own service sends them, never T3 Connect. The phone shows that an agent is waiting, and a tap opens the thread. No name of a project or thread and no content passes through Lazurio, Apple or Google. The message carries only a reference that means nothing outside Lazurio. The service does not exist yet and is a stage of its own.
9. **Supply chain.** ADR 0001, point 5, applies: exact versions, verified checksums, nothing younger than seven days, actions pinned to commits.

## Not part of it

A native chat or thread list, a native choice of Environment, work offline, Agent Desktop (an iPhone cannot be operated by an Environment, 0240), extensions of mobile browsers, and a background service.

## Alternatives considered

- **Expo and React Native.** It would add a framework with its upgrades for a handful of screens, and the network and the web view would still be written in Swift and Kotlin. The common web view component (`react-native-webview` 14.0.1) sets no proxy on an iPhone, answers a proxy's password request without checking who asks, and opens a page when its rule does not answer within 250 ms. It becomes the better choice if large parts of the app are to be native.
- **T3 Code's mobile app.** It is a second, native chat. Decision 0241 wants the same web chat as on the computer.
- **The Tailscale app and a browser.** It works for technical people (0241, amendment of 2026-12-20, point 5) and stays optional.
- **A repository of its own.** The network part and the rules for pages are shared with the desktop app, so a second repository would add releases of a shared library without a benefit.

## Consequences

- The repository gets two more languages and their tools (Xcode, Gradle, the Android NDK), only below `apps/mobile`. The trials this ADR rests on stay in `proofs`: throwaway Go, Java, Swift and Python that ship nowhere, with workflows of their own.
- Two implementations of a small shell and of one table of rules have to stay equal. The shared cases hold them together.
- The library's files live in `helpers/tailnet`, so a change there runs the desktop app's checks as well.
