# Lazurio App on phones

The phone apps are small native apps around the web Lazurio, with the Organization's network inside them. Android and iPhone with iPad are here; [ADR 0010](../../docs/adr/0010-phone-app.md) sets their limits. What is here now is a **trial** for a few phones: it must show that the web Chat comes back after the phone slept, changed its network or ended the app. Nothing here is a release.

## Android

- `android/app/src/main` is the app:
  - `pages`: what may open where, in plain Kotlin. It is the counterpart of the desktop's `Navigation.ts`, and both run the cases of `packages/shared/navigation/cases.json`.
  - `tailnet`: the conversation with the tailnet library, the sealed key of the node and the phone's networks.
  - `shell`: the window, the web view and its guard, the screens and the files.
- `android/app/src/trial` is the measurement and its screen "Výsledek zkoušky". It is a flavor of its own: without the folder and the flavor in `app/build.gradle.kts` the app stays whole.
- `helpers/tailnet/mobile*.go` makes the tailnet helper a library. The app speaks to it in the same messages the desktop app sends to the helper's process (`proto/lazurio/app`), over pipes. A third pipe carries what only a phone has to say, such as its networks and each return of the app to the front, and a fourth what only a phone has to hear: its sign-in.
- `testnet` plays the tailnet, an Environment and a few sites of the internet for the tests in an emulator.

### Build and test

The build needs JDK 21, Go and the Android SDK with `platforms;android-36`, `build-tools;36.0.0` and `ndk;29.0.14206865`; `ANDROID_HOME` leads to the SDK.

```sh
cd apps/mobile/android
./gradlew testTrialDebugUnitTest lintTrialRelease assembleTrialRelease
```

The release build is unsigned. The workflow **Phone (Android)** keeps it as the artifact `lazurio-app-trial-unsigned`, and [`sign-trial.sh`](android/sign-trial.sh) signs it with a key of the computer that installs it. The artifact also has the same app as a bundle for Google Play; [`sign-bundle.sh`](android/sign-bundle.sh) signs it with the upload key, and Google signs what people install. [`QA.md`](android/QA.md) leads through the trial on a real phone.

The tests in the emulator run only in the workflow (`testnet/emulator.sh`). `TestUpdateKeepsTheDevice` needs an earlier build (`-old`), on Android signed with the same key, and is skipped without one: on iPhone it runs for a pull request that gets the label `phone-ios-update`.

The checksums of the libraries and plugins were written on Linux; a Mac needs a few more, for its own `protoc` and `aapt2`. After a change of a library or a plugin, write them again with an empty cache, because Gradle leaves out what an old one already holds, and read the difference:

```sh
GRADLE_USER_HOME=$(mktemp -d) ./gradlew --write-verification-metadata sha256 testTrialDebugUnitTest lintTrialRelease assembleTrialDebug assembleTrialRelease
```

### Where Android's web view leaves a gap

Android tells an app about fewer loads than Electron does, so the guard stands in three places (`NavigationGuard.kt`). It tells of no redirect that repeats a POST (307 and 308) and of no redirect inside a frame. So every page of Lazurio gets one more content policy before its first script runs (`PagePolicy.kt`): its frames and its forms stay in Lazurio, also when a server redirects them, and the request to the other site never leaves. The pages of a sign-in at GitHub get one too: no frames, and their forms stay at GitHub or come back to Lazurio. What remains:

- **A form that a server sends on to another site with status 307 or 308**, which repeat the form there, opens nowhere, where the desktop opens the system's browser. Nothing of it leaves. Other forms open in the system's browser as on the desktop.
- **A `blob:` or `data:` file**, which a page made itself, cannot be saved. It would need a script in the page that hands the bytes to the app, and pages have no way to the app. The app says so.

## iPhone and iPad

The app is the counterpart of the one for Android, in Swift and for iOS 17 or later. It does the same things in the same order, and its folders have the same names:

- `ios/App` is the app: `Pages`, `Tailnet` and `Shell` as on Android, `Protocol` made from `proto/` by [`protocol.sh`](ios/protocol.sh), and `Resources` with its words and colours.
- `ios/Trial` is the measurement and its screen "Výsledek zkoušky". Without the folder, and with an entry of its own, the app stays whole.
- `ios/library` builds `helpers/tailnet` for the app. Xcode runs it before it compiles the app.
- `ios/Tests` are the tests without a network, `ios/Driver` is the hand that taps for the scenarios of `testnet`.
- [`ios/NAVOD.md`](ios/NAVOD.md) leads a person through the trial on their own iPhone, in Czech.

### Build and test

The build needs Xcode 26 and Go.

```sh
cd apps/mobile/ios
xcodebuild test -project LazurioApp.xcodeproj -scheme LazurioApp -only-testing:Tests \
  -destination 'platform=iOS Simulator,name=iPhone 17'
```

The scenarios in a simulator run only in the workflow **Phone (iOS)** (`testnet/simulator.sh`), because they give the Mac's own names to the test network for a while.

### Packet buffers

For iOS the tailscale library holds 64 packets at once, a number for the small memory of a network extension. After a sleep of about 15 minutes that was too few for the connection to come back. The app has no such limit of memory, so `library/build-library.sh` builds a copy of the library in which one file says 4,096 (`library/mem_ios.go` says why). `library/patch-tailscale.sh` knows the checksum of the original, so **the build stops when a newer tailscale changes that file**: read what changed, change `mem_ios.go` to match, and write the new checksum into the script. A unit test reads the number back from the library inside the built app, and the result of the trial shows it.

### Where the app starts

At the page the person left it on, whoever ended the app and however long ago. Both apps keep its address in a file of their own that no backup takes along, never a page of a sign-in. Sign-out and another account forget it. When the page does not load, its screen leads to the Overview, and the next start is there.

### What differs from Android

- WebKit asks the app about every load before it sends it, also about a redirect of a form and of a frame. The gaps of Android's web view are closed here.
- A `blob:` or `data:` file can be saved, because WebKit hands it to the app without a script in the page.
- The web view keeps the proxy's password to itself and never asks the app for it.
- WebKit says only after a minute that an Environment does not answer, so the app gives up after 20 seconds itself.
- The text of pages follows the system's size on an iPhone, up to 1.5 times. The web view of an iPad cannot do that; two fingers enlarge a page on both.
- iOS does not tell an app why its earlier process ended, and has no counter of the battery's charge. The result leaves both out.

### To TestFlight

The workflow **Phone (iOS) to TestFlight** signs a build of the branch `phone-trial` and uploads it for the team's own testers. It runs only for a push to that branch, so the trial can go to phones before it is on `main`. It stops at once unless the GitHub Environment `lazurio-app-phone-trial` exists, has a required reviewer, cannot be bypassed by administrators and opens to `phone-trial` alone. It needs, all from one Apple Developer team:

| What                                                                                                                       | Where it goes                                                                      |
| -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| App ID `io.lazurio.app.trial`, explicit, without extra capabilities                                                        | Apple Developer, Identifiers                                                       |
| The app's record in App Store Connect with that ID, named "Lazurio App zkouška" (a number after it when the name is taken) | App Store Connect, Apps                                                            |
| Certificate _Apple Distribution_ with its private key, as a `.p12` with a password                                         | secrets `IOS_DISTRIBUTION_P12` (base64) and `IOS_DISTRIBUTION_P12_PASSWORD`        |
| Provisioning profile _App Store Connect_ for that ID and certificate                                                       | secret `IOS_TRIAL_PROFILE` (base64)                                                |
| App Store Connect API key of the team, role _Developer_                                                                    | secrets `APPLE_API_KEY_P8` (the `.p8`), `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`  |
| The team's ID                                                                                                              | the variable `APPLE_TEAM_ID`                                                       |
| The testers as users of the team in App Store Connect, in an internal group                                                | App Store Connect, TestFlight                                                      |
| An answer about encryption: standard algorithms beyond what iOS has (WireGuard), not in the App Store in France            | `ITSAppUsesNonExemptEncryption` in `Info.plist`; answer again before the App Store |

Testers can also run the iPad app on a Mac with Apple silicon: the group in TestFlight has a setting of its own for it, "Test iPhone and iPad apps on Apple silicon Macs". It is on in the group; the app has not been tried there yet. A Mac shows the sign-in, the pages and files, but not how the connection returns after an iPhone's sleep or a change of network.

## What the library does for both phones

### One sign-in

`helpers/tailnet/mobile_sign_in.go` signs the person in once for the app, its node and its pages ([ADR 0010](../../docs/adr/0010-phone-app.md), point 5):

1. The app sends `{"signIn": true}`, and the library answers `{"open": "<address at Lazurio Auth>"}`. The app opens it in the system's window.
2. The window returns to `http://127.0.0.1:<port of the proxy>/callback/<random>`. The library exchanges the code (PKCE), seals the session with the app's key and says `{"signedIn": true}`. Then it says `{"close": true}`, the app closes the window, and the library goes on with the networks of the account (below).
3. A page that asks Lazurio Auth who the person is waits while the app sends `{"handOver": true}`. The answer comes within 5 seconds: the session's cookies for the web view, `signIn` (the app shows its sign-in screen and starts the page's way again afterwards) or `page` (Lazurio Auth offers no hand-over, so the page shows its own form). `PageSignIn` in both apps holds these rules.

The return works without any change of Lazurio Auth: its client `lazurio-app` allows `http://127.0.0.1/callback/*` on every port. On Android the app stands behind the browser's window meanwhile, and the system takes the network from such an app after five seconds and freezes it after a minute. The browser therefore holds on to the app's empty service `KeptAwake` for as long as its window is open (`SignInWindow.kt`, with `androidx.browser`). A browser that does not do that still finishes the sign-in once the person comes back to the app. An address of the app's own (`io.lazurio.app:/…`) as a second return at Lazurio Auth would not need any of it. No token, code or cookie reaches a log or the result of the trial.

The tests play Lazurio Auth, GitHub, Google and Apple (`testnet/auth.go`) with redirects and with a POST from one site to another. Real accounts, passkeys and the control server's own question need a person ([`ios/NAVOD.md`](ios/NAVOD.md), [`android/QA.md`](android/QA.md)). A passkey of a page **inside** the web view is another matter and is not promised (ADR 0010, point 4).

### A sign-in to an Integration

A person taps Connect in the Integrations of an Environment and signs in to the service in the system's window. That window belongs to the browser, which reaches no Environment, so the service returns to a port of the library (`helpers/tailnet/mobile_integration.go` and `mobile_integration_return.go`). It is the phone's side of the contract the desktop app has in `IntegrationSignIn.ts` (LazurioPlatform, `docs/integrations.md`, "A sign-in Lazurio App carries"), and it knows no service by name.

1. The page navigates to `/api/integrations/app-return?session=…`. The app stops that and tells the library the address, the page, whether the page's main frame asked, how long ago the person touched it, and the web view's cookies for the Environment: `{"integration": {"address": …}}`. They stay in memory.
2. The library takes the sign-in or says `{"integration": {"goesOn": true}}`. The address then loads as in any browser.
3. It opens its port, asks the Environment for the service's address with the page's own session over the app's own network, checks it, and says `{"integration": {"open": …}}`. The page learns nothing of it.
4. The service's answer closes the window and goes to the Environment once. The page, which asks the Environment how it goes, shows the outcome.
5. The page's end, the window's end, another account, the end of its network in this app, ten minutes or the end of the app end the sign-in: the port closes and the Environment hears of it.

`packages/shared/integrations/sign-in-cases.json` is the one table for both phones: what is taken over, which address opens, what the port takes and how whole sign-ins end. The library runs it. `TestIntegration…` in `testnet` go the same way in the whole app; `testnet/integrations.go` plays the Launchpad and the service.

- **It belongs to one network:** the one its page's Environment is in when it begins, whichever others the person has. When the account loses that network, or its zone goes to another one, the library ends the sign-in first, gives its last word up to two seconds, and only then stops the node. No other network and no other account ever carries a part of it, not even the cancellation of a sign-in that an earlier run of the app left behind. The cases are `networks` in the table, and `TestNetworksIntegration…` in `testnet`.
- **Behind the window.** On Android the browser holds on to the app's `KeptAwake`, so the port answers also after minutes. On an iPhone the window is a part of the app. Both stand still together while the person is in another app, and the library looks after its port at the return.
- **When the system ends the app meanwhile,** no page is left to say so. The library keeps the handle of the open sign-in, sealed with the session and without the service's address, state or code. The next start tells the person to connect again, and the Environment to stop waiting. It asks with the gateway's cookie, which lasts for days and so outlives the app in the web view; without it the Environment ends the sign-in by itself after ten minutes. On Android the browser's window outlives the app. Whoever finishes there sees the browser's own page that nothing answers, and the message once they are back.
- **Android does not say which frame of a page asks.** Once the page has loaded a frame (`NavigationGuard.framed`), the app asks the page itself whether any of its frames may take the window away (`FRAMES_STAY` in `PageView.kt`): each has to be an iframe with a `sandbox` that does not allow it. The Platform's frames, Buddy's window among them, are all such. With any other frame the app takes nothing over, and the sign-in goes on as in any browser. WebKit names the frame, so an iPhone needs none of this.
- **A screen reader's double tap is no touch** to either system. The sign-in then goes on as in any browser, whose return does not reach the Environment.

### This device in the network

After the sign-in the library registers the phone's own node in each of the person's networks without a page (`helpers/tailnet/mobile_registration.go`; the walk with every check of an address is in `mobile_registration_walk.go`). [ADR 0010](../../docs/adr/0010-phone-app.md), point 5, says what holds, and ADR 0011 why. An Admin still approves the device.

- The library tells the app how the device stands in each network: `"device": {"step": "tap"}` while the network waits for it, and its name, comparison code and address once the node runs.
- The app answers with `{"connect": true}` (the person's tap, for every network that waits), `{"openNode": "<network>"}` (the control server's page in the system's window) or `{"startOver": "<network>"}` (a new device in place of this one).
- The window closes by itself once a device that somebody confirmed on that page runs.
- `packages/shared/registration/phone-cases.json` is the one table for both phones. The library runs it against a control server and a Lazurio Auth in memory, with hours passing in no time.
- `TestRegister…` in `testnet` go the same way in the whole app. `testnet/registration.go` answers as Headscale does.
- `TestRegistrationWithHeadscale` runs the library against a real Headscale: a new device, one that expired and one that was removed, with the app open and closed, and starting over. It needs `LAZURIO_HEADSCALE=<binary>`; the workflow downloads the version the networks run. Headscale does not promise to keep these paths, so the test has to pass before a network moves to another version.

### Several networks

The app has no network built in. `helpers/tailnet/mobile_directory.go` reads the networks of the person's account from Lazurio Auth, and `mobile_networks.go` keeps a node for each. [ADR 0010](../../docs/adr/0010-phone-app.md), point 5, says what holds.

- **At the start** the app sends `{"open": {"key": "<its key>", "hostname": "<name>", "earlierNode": "<folder>"}}`. `earlierNode` is the folder of the one node that builds before this had; the library takes it over when it belongs to the account.
- **The library then says all it knows, whole, after each change:** `{"networks": {"signedOut": …, "listed": …, "problem": …, "networks": [{"name": …, "domains": […], "node": "running", "device": {…}}]}}`. `screenOf` in both apps makes a screen of it and of the network the page's address belongs to; no other network has a say.
- `{"joined": "<network>"}` is a network that came later and runs now, which the app says in a short message. `{"wayOpen": "<network>"}` is the way to the Environment on the screen after a return.
- The app asks for the list anew by `{"readNetworks": true}` and starts a failed node again by `{"tryAgain": "<network>"}`.
- **On disk** each node has a folder of its own, `networks/<account>/<network>`, sealed by a key of its own. The keys and the list are sealed beside the session, by the app's key from the Keychain or Keystore. To remove the keys is therefore enough to end an account's devices here; the folders follow.
- `packages/shared/networks/phone-cases.json` is the one table: which lists are taken (the library), what happens to several networks (the library, with a control server for each), and the screens (both apps). `TestNetworks…` in `testnet` go the same way in the whole app, with two control servers.

**Why every network runs.** The other way was to start a network only when a page needs it. Two runs measured the app at rest with nodes in one, three and five networks (an emulator, and a simulator on a shared Mac):

|                                                          | 1 network   | 3 networks  | 5 networks |
| -------------------------------------------------------- | ----------- | ----------- | ---------- |
| Android, memory at rest                                  | 122 MB      | 128 MB      | 130 MB     |
| iPhone, memory at rest                                   | 69 MB       | 72 MB       | 74–76 MB   |
| Android, slowest of 13 short returns                     | 4.9 s       | 5.1 s       | 4.1 s      |
| iPhone, slowest of 13 short returns                      | 9.8 s       | 6.9 s       | 5.6 s      |
| iPhone, 15 minutes of sleep, six returns: mean (slowest) | 4.1 (7.6) s | 5.2 (8.4) s | –          |

The limit is 10 seconds from the return to the front until the connection works. With three networks an iPhone keeps it by less than two seconds on that Mac, so a real phone decides. A battery cannot be measured there at all.

### The way to an Environment

A page's connection to an Environment goes through the app's own node or nowhere (`helpers/tailnet/mobile_own_way.go`). tsnet's own way differs in two points, and both looked like a working app on a device with another VPN in the same tailnet:

- An address that is no peer of the node goes to the device's system, and so through the other VPN. A device the Admin has not approved yet has no peers.
- On an iPhone and an iPad tsnet refuses the tailnet's whole DNS configuration ("getting OS base config is not supported"), because its library expects the system's VPN around it. It then asks the system for the Environment's name. So the app asks the tailnet's resolver itself.

The test network (`testnet/network.go`) leads the Environments' names to a resolver inside the tailnet, as a real control server does. A list of names from the control server hides the second point.

### The safety net of a return

After each return the library opens one tunnel of its own to the Environment on the screen, through the proxy as a page does. When none opens within 10 seconds, it starts the node anew behind the same proxy, once for each return (`helpers/tailnet/mobile_return.go`). The port and the password stay, so the page needs no new load. A search never counts time without a network, and never renews a node that waits for a sign-in. The result of the trial says when the safety net acted.

A new start of the node alone is enough for one that got stuck. `ios/library/stuck-node.sh` measures it on Linux: a library with tailscale's own 64 packet buffers stands still for 200 seconds, then has to open many tunnels at once. Two runs with 20, 40, 80 and 120 tunnels, watched for 90 seconds after waking:

| Library                                    | Got stuck | Came back                                                                                       |
| ------------------------------------------ | --------- | ----------------------------------------------------------------------------------------------- |
| 64 buffers, safety net                     | 7 of 16   | 7 of 7, after 16.4 s; after 14.4 s since the stuck node has one second to stop instead of three |
| 64 buffers, no safety net                  | 9 of 16   | none                                                                                            |
| no limit, no safety net (120 tunnels only) | 0 of 4    | –                                                                                               |

Of the 14.4 seconds, 10 are the attempt before it, 1 is the wait for the stuck node and 3 are the new one's start. The measurement runs for a pull request that gets the label `phone-ios-stuck-node`.

The library renews the connections of every network at once, and searches only the way to the Environment on the screen. Renewing the open Environment's network first and the others after it was measured with three networks, on a build from before the networks of the account, with 15 minutes of sleep and six returns each way in a simulator of an iPhone: the slowest return took 7.4 s either way, and the mean was 4.4 s instead of 5.4 s, which so few returns do not tell from chance. In an emulator of Android, after one minute, both took 0.5 to 0.8 s. So the simpler way stays.

An app takes part with two events in the third pipe and one habit:

- `{"awayMillis": 60000, "host": "<host of the Environment on the screen>"}` on its return. Without `host` the library only renews its connections.
- `{"left": true}` when it leaves the front, so that the time it stands still does not count.
- It wakes the page when the library says `{"wayOpen": "<network>"}` for the network the page is in, and when that network's node comes to run.

Both apps do this.

When another app took the proxy's port meanwhile, the library starts over on another port with another password. Android's web view asks the app for that password only for a page or its resource and never for a WebSocket, so the app then has the page ask for something small (`PageView.kt`, `wake`) before it wakes it.

### Lost packets

This version of tailscale can need a minute for a few megabytes once a burst of packets was lost, because of an error in gVisor's RACK (tailscale/tailscale#21946). The phone library therefore uses tailscale's own switch and turns RACK off (`helpers/tailnet/mobile_recovery.go`). Two nodes on one Linux computer sent 3 MB to each other again and again, half of the time in each direction:

| Setting            | Transfers | Took more than 1 s | Longest |
| ------------------ | --------- | ------------------ | ------- |
| RACK, as delivered | 3,179     | 19                 | 91 s    |
| without RACK       | 4,447     | 0                  | 0.4 s   |

A test asks the TCP of a running node whether RACK is really off. Turn it on again when `helpers/tailnet/go.mod` has google/gvisor#15432 and google/gvisor#16081.

### When the library ends the app

An error in the library ends the whole app, and the system's report then names only the thread that did it. So the library keeps what Go says about it in its own folder, in the file `crash` (`helpers/tailnet/mobile.go`). It stays on the phone. The scenarios read it after each test and fail when something was added.
