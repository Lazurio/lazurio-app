# 0010 — The phone app: two small native apps around the web chat

- **Status:** proposed. The product owner decided on 2026-12-27 the technology (Swift and Kotlin), the place (`apps/mobile` in this repository), the exception to this repository's maintenance scope, and that the app is built only after the trial on real phones passes. The other points are this ADR's proposal and take effect when it is merged. It authorizes no release.
- **Related:** decisions 0240, 0241 (amendment of 2026-12-20, points 3 to 6), 0246, 0248 and 0252 of the [Lazurio decision register](https://github.com/Lazurio/LazurioPlatform/blob/main/docs/decision-register.md), [ADR 0001](0001-technological-foundation.md), [ADR 0002](0002-sign-in-pages.md), [ADR 0003](0003-node-state-sealed.md), [ADR 0005](0005-installers-updates-and-channels.md), [ADR 0008](0008-tailnets-from-a-directory.md)

## Context

A person on an iPhone, an iPad or an Android device is to work in the same web chat as on a computer, over the app's own connection, without the Tailscale app and without a VPN. Decision 0241 left the technology to a separate assignment. An iPhone lets no app start a child process, and both systems suspend an app that is not in front, so the desktop app cannot simply be rebuilt.

The web draws the chat, the choice of Environment and every other screen of Lazurio. What stays native is small: connecting, signing in the node, waiting for approval, the strip that names the page, files and errors. The part that decides whether the app works at all is the network under the web view.

## Decision

1. **Two native apps, no shared UI framework.** Swift with `WKWebView` for iPhone and iPad (iOS 17 or later, 0246, which is also the first with a proxy for one web view), Kotlin with `WebView` for Android. This is a deviation from ADR 0001, point 1 (three languages) and point 2 (one TypeScript toolchain), for `apps/mobile` only. The desktop app keeps ADR 0001 unchanged.
2. **The place is `apps/mobile/ios` and `apps/mobile/android`,** with version numbers and checks of their own. A change of the phone app never causes a release of the desktop app.
3. **The network part is `helpers/tailnet`, built as a library.** The nodes, the proxy, the sealed state and the protocol of `proto/` are the same code.
   - The library adds files with a build tag of its own to the same package. Existing files and the protocol change only when the desktop app needs it too. The desktop helper built before and after such a change must be byte for byte the same.
   - The library's entry calls `checkBuild(missingOmissions())` before anything else and starts nothing when it fails, as `main()` does. It never calls `closeInheritedFDs()`, which would close the app's own descriptors.
   - On Android, apps may not read the network's interfaces, so the app tells the library its networks and each change of them.
   - The proxy keeps its port and its password for as long as the app runs. After the app returns to the front, it checks that the proxy still listens, opens it again on the same port when it does not, and tells the nodes to renew their connections.
   - The state key is sealed by the Keychain or the Android Keystore, for this device only, and is left out of backups (ADR 0003).
   - There is no VPN, no inbound access and no proxy for other apps (0246).
4. **Pages hold no power.** ADR 0001, point 4, and ADR 0002 apply to the phone.
   - There is no bridge between a page and the app: no script interface, no messages, no injected object.
   - What may open is decided natively, in one table of cases shared with `Navigation.ts` and tested in TypeScript, Swift and Kotlin. It covers links, forms, redirects, frames and new windows.
   - **No other app gets the proxy's password.** On Android a web view asks for it without naming the port, so a page must not reach the phone's own loopback addresses. A test with a foreign server on the loopback proves it.
   - A native strip names the application and its Environment, from the page's address and the Environment's gateway, never from the page's title (0248). During a sign-in it names the site.
5. **Sign-in is the desktop app's:** the node in the system's browser, the pages in the app's own session (ADR 0008, point 7). One sign-in for both comes with the desktop app, not before it.
6. **Real phones first.** A trial app with the identity `io.lazurio.app.trial` measures how the chat's connection returns after sleep, a change of network and the end of the app's process, and how it ends after access is removed (0252, 300 seconds). Limits are written down before the measurement. If the trial fails, building stops and another network path goes to a decision. Another UI framework would not solve it.
   - The trial app measures by itself. Its report holds no addresses, names of hosts, accounts, keys or content.
   - Nothing connects to a person's own phone (0240).
7. **Releases.** The identity is `io.lazurio.app`. The trial has its own identity and its own key, and neither ever becomes the real one.
   - iPhone builds go through TestFlight. An upload runs from a GitHub Environment with a required reviewer, as in ADR 0005.
   - Who holds Android's app signing key is decided before the first build that people keep, because it can never change afterwards.
   - A release, a store, notifications and each upload have their own approval.
8. **Supply chain.** ADR 0001, point 5, applies: exact versions, verified checksums, nothing younger than seven days, actions pinned to commits.

## Not part of it

A native chat or thread list, a native choice of Environment, work offline, Agent Desktop (an iPhone cannot be operated by an Environment, 0240), extensions of mobile browsers, a background service, and notifications until they get their own decision.

## Alternatives considered

- **Expo and React Native.** It would add a framework with its upgrades for a handful of screens, and the network and the web view would still be written in Swift and Kotlin. The common web view component (`react-native-webview` 14.0.1) sets no proxy on an iPhone, answers a proxy's password request without checking who asks, and opens a page when its rule does not answer within 250 ms. It becomes the better choice if large parts of the app are to be native.
- **T3 Code's mobile app.** It is a second, native chat. Decision 0241 wants the same web chat as on the computer.
- **The Tailscale app and a browser.** It works for technical people (0241, amendment of 2026-12-20, point 5) and stays optional.
- **A repository of its own.** The network part and the rules for pages are shared with the desktop app, so a second repository would add releases of a shared library without a benefit.

## Consequences

- The repository gets two more languages and their tools (Xcode, Gradle, the Android NDK), only below `apps/mobile`.
- Two implementations of a small shell and of one table of rules have to stay equal. The shared cases hold them together.
- The library's files live in `helpers/tailnet`, so a change there runs the desktop app's checks as well.
