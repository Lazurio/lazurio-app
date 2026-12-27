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

The release build is unsigned. The workflow **Phone (Android)** keeps it as the artifact `lazurio-app-trial-unsigned`, and [`sign-trial.sh`](android/sign-trial.sh) signs it with a key of the computer that installs it. [`QA.md`](android/QA.md) leads through the trial on a real phone.

The tests in the emulator run only in the workflow (`testnet/emulator.sh`).

The checksums of the libraries and plugins were written on Linux; a Mac needs a few more, for its own `protoc` and `aapt2`. After a change of a library or a plugin, write them again with an empty cache, because Gradle leaves out what an old one already holds, and read the difference:

```sh
GRADLE_USER_HOME=$(mktemp -d) ./gradlew --write-verification-metadata sha256 testTrialDebugUnitTest lintTrialRelease assembleTrialDebug assembleTrialRelease
```

### Where Android's web view leaves a gap

Android tells an app about fewer loads than Electron does, so the guard stands in three places (`NavigationGuard.kt`). What still passes, as the emulator's tests show:

- **A server of Lazurio that redirects a POST with status 307 or 308** to another site. The request with its form reaches that site. The app then takes the page off the screen. A page alone cannot do this: its form is refused when it leads to another site directly.
- **A server of Lazurio that redirects a frame inside its page** to another site. The frame shows that site. The site gets no more than any framed page: no password, no way to the app and no way to move the whole window.
- **A `blob:` or `data:` file**, which a page made itself, cannot be saved. It would need a script in the page that hands the bytes to the app, and pages have no way to the app. The app says so.
