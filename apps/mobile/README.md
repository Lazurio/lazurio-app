# Lazurio App on phones

The phone apps are small native apps around the web Lazurio, with the Organization's network inside them. Android is here; [ADR 0010](../../docs/adr/0010-phone-app.md) sets their limits. What is here now is a **trial** for a few phones: it must show that the web Chat comes back after the phone slept, changed its network or ended the app. Nothing here is a release.

## Android

- `android/app/src/main` is the app:
  - `pages`: what may open where, in plain Kotlin. It is the counterpart of the desktop's `Navigation.ts`, and both run the cases of `packages/shared/navigation/cases.json`.
  - `tailnet`: the conversation with the tailnet library, the sealed key of the node and the phone's networks.
  - `shell`: the window, the web view and its guard, the screens and the files.
- `android/app/src/trial` is the measurement and its screen "Výsledek zkoušky". It is a flavor of its own: without the folder and the flavor in `app/build.gradle.kts` the app stays whole.
- `helpers/tailnet/mobile*.go` makes the tailnet helper a library. The app speaks to it in the same messages the desktop app sends to the helper's process (`proto/lazurio/app`), over pipes. A third pipe carries what only a phone has to say: its networks and each return of the app to the front.
- `testnet` plays the tailnet, an Environment and a few sites of the internet for the tests in an emulator.

### Build and test

The build needs JDK 21, Go and the Android SDK with `platforms;android-36`, `build-tools;36.0.0` and `ndk;29.0.14206865`; `ANDROID_HOME` leads to the SDK.

```sh
cd apps/mobile/android
./gradlew testTrialDebugUnitTest lintTrialRelease assembleTrialRelease
```

The release build is unsigned. The workflow **Phone (Android)** keeps it as the artifact `lazurio-app-trial-unsigned`, and [`sign-trial.sh`](android/sign-trial.sh) signs it with a key of the computer that installs it. The artifact also has the same app as a bundle for Google Play; [`sign-bundle.sh`](android/sign-bundle.sh) signs it with the upload key, and Google signs what people install. [`QA.md`](android/QA.md) leads through the trial on a real phone.

The tests in the emulator run only in the workflow (`testnet/emulator.sh`). `TestUpdateKeepsTheSignIn` needs an earlier build signed with the same key (`-old`) and is skipped without one.

The checksums of the libraries and plugins were written on Linux; a Mac needs a few more, for its own `protoc` and `aapt2`. After a change of a library or a plugin, write them again with an empty cache, because Gradle leaves out what an old one already holds, and read the difference:

```sh
GRADLE_USER_HOME=$(mktemp -d) ./gradlew --write-verification-metadata sha256 testTrialDebugUnitTest lintTrialRelease assembleTrialDebug assembleTrialRelease
```

### Where Android's web view leaves a gap

Android tells an app about fewer loads than Electron does, so the guard stands in three places (`NavigationGuard.kt`). It tells of no redirect that repeats a POST (307 and 308) and of no redirect inside a frame. So every page of Lazurio gets one more content policy before its first script runs (`PagePolicy.kt`): its frames and its forms stay in Lazurio, also when a server redirects them, and the request to the other site never leaves. The pages of a sign-in at GitHub get one too: no frames, and their forms stay at GitHub or come back to Lazurio. What remains:

- **A form that a server sends on to another site with status 307 or 308**, which repeat the form there, opens nowhere, where the desktop opens the system's browser. Nothing of it leaves. Other forms open in the system's browser as on the desktop.
- **A `blob:` or `data:` file**, which a page made itself, cannot be saved. It would need a script in the page that hands the bytes to the app, and pages have no way to the app. The app says so.

## What the library does for both phones

### The way to an Environment

A page's connection to an Environment goes through the app's own node or nowhere (`helpers/tailnet/mobile_own_way.go`). tsnet's own way differs in two points, and both looked like a working app on a device with another VPN in the same tailnet:

- An address that is no peer of the node goes to the device's system, and so through the other VPN. A device the Admin has not approved yet has no peers.
- On an iPhone and an iPad tsnet refuses the tailnet's whole DNS configuration ("getting OS base config is not supported"), because its library expects the system's VPN around it. It then asks the system for the Environment's name. So the app asks the tailnet's resolver itself.

The test network (`testnet/network.go`) leads the Environments' names to a resolver inside the tailnet, as a real control server does. A list of names from the control server hides the second point.

### The safety net of a return

After each return the library opens one tunnel of its own to the Environment on the screen, through the proxy as a page does. When none opens within 10 seconds, it starts the node anew behind the same proxy, once for each return (`helpers/tailnet/mobile_return.go`). The port and the password stay, so the page needs no new load. A search never counts time without a network, and never renews a node that waits for a sign-in. The result of the trial says when the safety net acted.

A new start of the node alone is enough for one that got stuck: measured on Linux with the 64 packet buffers tailscale has on iOS, 7 of 7 stuck nodes came back, about 14 seconds after waking, and without the safety net none of 9 did.

An app takes part with two events in the third pipe and one habit:

- `{"awayMillis": 60000, "host": "<host of the Environment on the screen>"}` on its return. Without `host` the library only renews its connections.
- `{"left": true}` when it leaves the front, so that the time it stands still does not count.
- It wakes the page at every `Running` of the node, also when the node ran before: the library says it once more when the way is open.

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
