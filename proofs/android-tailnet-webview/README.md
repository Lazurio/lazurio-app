# Proof: the web Lazurio in an Android app with the built-in tailnet

The first proof for the phone app ([ADR 0010](../../docs/adr/0010-phone-app.md)). It is not Lazurio App and ships nowhere. It answers one question: can an Android app reach an Environment's page through Lazurio App's own tailnet helper, without Tailscale installed, a VPN or any special permission?

**Yes.** On an emulator with Android 16 (API 36, WebView 133), on 2026-11-26:

1. The app starts the desktop app's tailnet helper (`helpers/tailnet`) as a child process and speaks the helper protocol with it (`proto/lazurio/app`, size-delimited protobuf over standard input and output), exactly as the desktop app's main process does.
2. The helper reports its loopback proxy with a password made for this start. The app keeps the node's state key sealed by the Android Keystore, the phone's counterpart of [ADR 0003](../../docs/adr/0003-node-state-sealed.md).
3. The WebView sends only the tailnet's own names to the proxy (androidx.webkit `ProxyController` with a reverse bypass list), as the desktop app's PAC script does. Every other address goes directly.
4. **The app answers the proxy's password challenge** (`WebViewClient.onReceivedHttpAuthRequest` with host `127.0.0.1` and realm `Lazurio App`), so no page ever sees the password.
5. The node asks for a sign-in, a person confirms it on the test control server's page, and the node runs.
6. The WebView loads a page served by a node that exists only inside the test tailnet.

Checked by hand at the same time: a process of another user (`adb shell`) that connects to the proxy without the password, or with a wrong one, gets `407 Proxy Authentication Required`, and outside the app the Environment's name does not resolve.

The screen with which these steps were done by hand is not kept here: the trial below takes the same path without a person. It was [an activity of its own](https://github.com/Lazurio/lazurio-app/pull/123).

## What is here now

The [connection trial](../phone-connection/README.md) measures whether a lasting connection holds on the same path, and uses this folder. How to run it is in its README.

| Folder            | What                                                                                                                                                                                               |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app/`            | the trial's Android app: the helper's process, the sealed key, one WebView                                                                                                                         |
| `helper-overlay/` | the one file that the helper needs on Android (below)                                                                                                                                              |
| `hostenv/`        | the test tailnet for both phones: a control server that asks every new node to sign in, a DERP relay with STUN, and the test Environment's node. It writes `ca.pem` and `tailnet.json` for the app |

Only a debuggable build trusts the test CA (`network_security_config.xml`, `debug-overrides`).

## What the helper needed on Android

The helper's code is unchanged. One file is added at build time with `go build -overlay` ([helper-overlay/androidbin_proof.go](helper-overlay/androidbin_proof.go)), for three things Android does differently:

| On Android                                                                         | In the proof                                                                                                               | In the real app                                                                                                                   |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Apps may not read network interfaces over netlink, so `net.Interfaces` fails       | Tailscale's `feature/androidbin`, which builds one interface from a routed UDP socket; the helper is a static Linux binary | The app tells the helper its networks and each change of them, as Tailscale's Android app does (`netmon.RegisterInterfaceGetter`) |
| There is no `/etc/resolv.conf`                                                     | `androidbin` resolves through Android's DNS daemon; the control client's own resolver is pointed at it                     | A cgo build for Android, whose resolver goes through bionic                                                                       |
| A Linux build binds its dials to the default route's interface, found over netlink | Turned off (`netns.SetEnabled(false)`)                                                                                     | The Android build of tsnet does not bind                                                                                          |
