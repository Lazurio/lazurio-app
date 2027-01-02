# Trial: does a WebSocket hold over the built-in tailnet on a phone?

The first proofs ([Android](../android-tailnet-webview/README.md), [iOS](../ios-tailnet-webview/README.md)) loaded one page. The web Chat needs a connection that lasts, so this trial keeps a WebSocket open through the same path (web view, loopback proxy with its password, `helpers/tailnet`, a test Environment) and disturbs it. It is not Lazurio App and ships nowhere.

**The connection holds as long as the app is in front of the person, and the page gets it back after everything the trial did to it, with one exception: an iPhone that slept for about a quarter of an hour. That one is explained below, and its cure is measured.** What brings it back is the page's own recovery. A WebSocket nobody recovers does not survive a longer sleep, on either system.

## What was measured

The page opens two WebSockets to the test Environment. Each side sends two numbered messages a second and answers the other's. The **plain** one never reconnects. The **chat** one follows the rules of the web Chat at the time of the trial: a ping after 10 s of silence, 15 s for an attempt, growing waits between attempts, and a new attempt at once when the page becomes visible. The page counts missing messages and gaps by itself and posts them to the test server; there is no bridge between the page and the app. "Back" below is the time from the page being visible again, or from the disturbance, to the first message the page received.

All of it ran in GitHub Actions on 2026-12-27: Android 16 (WebView 133) in an emulator on `ubuntu-latest`, iOS 26.2 and 18.6 in simulators on `macos-15`. Runs: all cases [1](https://github.com/Lazurio/lazurio-app/actions/runs/52092820425), [2](https://github.com/Lazurio/lazurio-app/actions/runs/52095546232), [3](https://github.com/Lazurio/lazurio-app/actions/runs/52098052447), [4](https://github.com/Lazurio/lazurio-app/actions/runs/52102117557), [5](https://github.com/Lazurio/lazurio-app/actions/runs/52116756862), [6](https://github.com/Lazurio/lazurio-app/actions/runs/52167670461) (the last one ran all of the code that measures as it is here), only long sleeps on iOS [1](https://github.com/Lazurio/lazurio-app/actions/runs/52125976287), [2](https://github.com/Lazurio/lazurio-app/actions/runs/52143324612), [3](https://github.com/Lazurio/lazurio-app/actions/runs/52157070155). A fraction is successful attempts of all attempts in these runs. The runs' artifacts expire; the numbers stay here.

**Versions.** The numbers hold for `tailscale.com` at `96467f7d1642` with `wireguard-go` at `db3888e688e9`, built with Go 1.27.4. `helpers/tailnet` has the same two today, so the long sleeps were not repeated. Newer are Go (1.27.5), the `golang.org/x` libraries and two small changes in the helper itself (it closes inherited descriptors at its start and logs a refused name); what was measured with them is [below](#on-the-current-dependencies). A new version of the tailnet library needs the full round again, above all the long sleeps on iOS.

| Case                                                  | Android 16                                                                                                                            | iOS 26.2                                                                                                                                   | iOS 18.6                                  |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| 1. Foreground, 10 min                                 | 12/12 held, about 1,209 messages each way, 0 lost, longest gap 0.7 s, median round trip 2–3 ms                                        | 3/3 held, 0 lost, longest gap 1.2 s                                                                                                        | 3/3 held, 0 lost, longest gap 1.0 s       |
| 2. Background, 1 min                                  | chat 24/24 in 0.2–3.1 s; plain silent until 48–50 s after the return (16/16 watched that long)                                        | chat 6/6 in 0.0–1.8 s; plain survived 6/6                                                                                                  | chat 6/6 in 0.8–1.9 s; plain survived 6/6 |
| 2. Background, 5 min                                  | chat 18/18 in 0.0–5.3 s; plain survived 18/18                                                                                         | chat 4/4 in 0.8–5.5 s; plain survived 4/4, once after 26 s                                                                                 | not run                                   |
| 2. Background, 11–12 min                              | not run                                                                                                                               | chat 9/9 in 5.8–7.6 s                                                                                                                      | not run                                   |
| 2. Background, 14–15 min                              | chat 12/12 in 0.1–5.0 s; plain dead 12/12                                                                                             | **chat 13/22**, those in about 5–9 s, the others not before 110 s or a new start of the app; **with more packet buffers 9/9 in 1.3–7.5 s** | chat 1/1 in 7.7 s                         |
| 3. Wi-Fi → mobile → Wi-Fi                             | 46/46 held, both sockets; gap up to 7.3 s to mobile, up to 0.4 s back                                                                 | cannot be shown: a simulator uses the Mac's network                                                                                        | the same                                  |
| 3. No network for 30 s                                | chat 34/34 in 1.5–13.8 s; plain survived, 21.5–21.7 s                                                                                 | cannot be shown                                                                                                                            | the same                                  |
| 4. Forced Doze, 5 min                                 | chat 20/20: 18 in 1.2–3.9 s, two in 6.4 s and 143 s (see below); plain dead 20/20                                                     | –                                                                                                                                          | –                                         |
| 4. Process frozen (`am freeze`), 1 min                | chat 23/23 in 0.0–1.5 s; plain came back only 5/23, why was not found                                                                 | –                                                                                                                                          | –                                         |
| 4. Process frozen, 5 min                              | chat 16/17 in 1.4–16.0 s, one attempt not observed (a fault of the measurement)                                                       | –                                                                                                                                          | –                                         |
| 5. Proxy ends and opens again, same port and password | chat 24/24 in 2.2–6.3 s, the app does nothing                                                                                         | chat 9/9 in 0.8–5.2 s, the app does nothing                                                                                                | chat 9/9 in 1.3–4.9 s                     |
| 5. Proxy opens on another port                        | dead until the app sets it; with the recipe below 16/16 in 0.2–0.5 s, no reload                                                       | dead until the app sets it; with the recipe 9/9 in 0.4–1.1 s, no reload                                                                    | the same, 9/9 in 0.4–0.7 s                |
| 5. The helper's process ends, the app starts another  | chat 24/24 in 7.8–11.9 s                                                                                                              | the helper is a part of the app                                                                                                            | the same                                  |
| 6. App ended and started                              | 30/30 without a new sign-in, first message in 2.9–7.6 s                                                                               | 25/25, 2.5–4.2 s                                                                                                                           | 9/9, 2.2–4.0 s, once 12.4 s               |
| 7. 50 MB up, by link and by `blob:`                   | hashes match once the app has its handlers: up 17/17, `blob:` 17/17, link 15/15 with OkHttp; without handlers nothing happens (18/18) | hashes match, 10/10 of each kind; without handlers link and `blob:` do nothing (10/10)                                                     | hashes match, 6/6 of each kind            |
| 8. iOS 17                                             | –                                                                                                                                     | the runner has no iOS 17                                                                                                                   | –                                         |

"The recipe" for another port: the app sets the new port (Android `ProxyController`, iOS `proxyConfigurations` on the same data store), on Android it also makes the page load one small resource, and then it tells the page to wake. Without the wake the chat came back too, only later: Android 11–25 s (18/18), iOS 7–26 s (18/18), because its own waits had grown meanwhile.

### What explains the numbers

- **Android cuts the network of an app about 5 s after it leaves the screen**, before any freezing (`onBlockedStatusChanged`: "network blocked for this app by the system"), and gives it back on return. No message arrives in the background on either system.
- **The connection nobody recovers** waits for TCP to send again, and TCP waits longer each time. That is why it was silent for 48–50 s after a one-minute break and why the page must ask for itself.
- **After a long sleep the first message takes about 5 s**, because the first WireGuard handshake is lost and the next goes out 5 s later.
- **Two slow returns from Doze (6.4 s and 143 s) were a fault of this trial's imitation of the Chat**: it lacked the Chat's rule for a wake that comes in the middle of an attempt. With the rule, 12/12 returned in 1.6–3.9 s. It shows how much depends on that rule.
- **After a long freeze the return may take up to 16 s**: an attempt begun before the freeze first has to use up its 15 s.
- **The Android WebView asks the app for the proxy's password only when a page or its resource needs it, never for a WebSocket alone.** On a new port a page with nothing but a WebSocket therefore stayed dead (15/15) until it loaded something. The password in iOS's proxy configuration is enough by itself.
- **WebKit bug [316948](https://bugs.webkit.org/show_bug.cgi?id=316948)** (old connections reused after `proxyConfigurations` change) did not show here: the old proxy was gone, so its connections were dead. An app that changes the port while the old proxy still runs may meet it.

### The long sleep on iOS: found, explained, and what cures it

After a sleep of about a quarter of an hour the page on iOS sometimes never came back, though the page, the app and the proxy all worked. Every new tunnel timed out, and waking the page, reloading it, telling the node about a network change and rebinding its socket did not help. Starting the app again did (12–13 s).

The cause is in the tailnet library's iOS build, not in WebKit or in the proxy. It allows itself **64 packet buffers** in all (`wgengine/wgcfg/mem_ios.go`, meant for the memory limit of iOS network extensions), and packets that wait for a WireGuard handshake keep theirs. After a sleep there is no key, so everything the page and the proxy want to send waits. Once such packets hold all the buffers, the node has none left to read the answer to its own handshake into. The stacks of a stuck node show it: the readers of UDP, of the relay and of the tunnel all wait in `WaitPool.Get`. The stacks come from the five failures of the glance case below. The four earlier ones, before the trial could read stacks, looked the same from outside; one of them was watched for only half a minute, and one came back by itself after 111 s.

A test off the phone confirmed it: Linux nodes built with the iOS limit, stopped for 200 s, then given a burst of connections.

| Connections at once after waking | With the iOS limit                                                                 | Without a limit |
| -------------------------------- | ---------------------------------------------------------------------------------- | --------------- |
| none but the regular one         | 1/1 back                                                                           | 1/1 back        |
| 20, 40, 60, 80, 120              | 0/5 back within 235 s; 64 of 64 buffers out, 61–62 packets waiting for a handshake | 5/5 back        |

So the length of the sleep matters less than what wants to be sent on waking. On the simulator the page's process goes on during the sleep and keeps knocking on the proxy, which is one way to collect so many packets; a page that opens many connections on return is another.

With 4,096 buffers instead of 64 the simulator came back 9/9. The hardest case, the second sleep of 14 minutes with one glance at the app half a minute after leaving, failed 5/5 with 64 buffers and passed 3/3 with 4,096.

Android is less exposed: this library's Android build allows 4,096 buffers and lets at most 128 packets wait. The trial's helper is a Linux build, which has no limit, so the Android numbers above do not cover this.

### On the current dependencies

The short cases on 2026-12-28, with Go 1.27.5 and `golang.org/x` as in `helpers/tailnet`: two rounds on Android 16 ([1](https://github.com/Lazurio/lazurio-app/actions/runs/52191292335), [2](https://github.com/Lazurio/lazurio-app/actions/runs/52194830499)), one on iOS 26.2 with 4,096 packet buffers (in 2). Every page came back by itself or with the recipe. Two or fewer attempts of each say that nothing broke, not how often it holds.

| Case                                                | Android 16                | iOS 26.2               |
| --------------------------------------------------- | ------------------------- | ---------------------- |
| Foreground, 2 min                                   | 2/2 held, 0 lost          | 1/1 held, 0 lost       |
| Background, 1 min                                   | 2/2 in 0.5–0.6 s          | 2/2 in 0.7–1.0 s       |
| No network for 30 s                                 | 2/2 in 1.8–2.4 s          | –                      |
| Forced Doze, 1 min                                  | 2/2 in 0.5–2.0 s          | –                      |
| Proxy ends and opens again, same port and password  | 2/2 in 3.3–3.4 s          | 1/1 in 1.0 s           |
| Proxy opens on another port, with the recipe        | 2/2 in 0.2–0.3 s          | 1/1 in 0.4 s           |
| The helper's process ends, the app starts another   | 2/2 in 9.3–12.0 s         | –                      |
| App ended and started, no new sign-in               | 4/4 in 3.9–4.1 s          | 2/2 in 4.1–4.5 s       |
| 50 MB up, by link and by `blob:`, with the handlers | hashes match, 2/2 of each | hashes match, 1/1 each |

An earlier attempt on iOS measured nothing: the simulator did not answer for over three minutes after its start, so the app started after the script had stopped waiting. The script now waits until the simulator answers. The [first proof on iOS](../ios-tailnet-webview/README.md), with the library's own 64 buffers, passed on these dependencies too ([run](https://github.com/Lazurio/lazurio-app/actions/runs/52191292358)).

## What the real app has to do

1. **Keep the port and the password of the proxy for as long as the app runs.** Then the page needs nothing when the proxy comes back. The helper picks a new port at each start today; it would have to accept the port to open.
2. When the port does change (another process took it, the helper was started anew): set the proxy, on Android load one small resource through it, then wake the page. The trial sent the page a `visibilitychange`, which the Chat takes as a return; an `online` event is not enough, the Chat ignores it when it believes it is online. A small agreed hook in the Chat would be cleaner.
3. On Android watch the helper's process and start it again when it ends.
4. Tell the node about network changes and about waking. The trial's Android helper is a Linux build, which polls the network every 10 s and notices a long sleep by itself. In a real Android or iOS build tsnet does neither (`net/netmon`, `shouldMonitorTimeJump`), so the app must call it (`netmon.InjectEvent` and the interface getter).
5. **On iOS do not ship the library's 64 packet buffers.** The app runs the node itself, not in a network extension, so that limit does not apply to it. `tsnet` has no setting for it, so it takes a change upstream or a patched copy of one file, as this trial builds it (`BUFFERS` in `build-ios-app.sh`, which stops when the original file has changed). As a safety net the app should open one tunnel after each return and start the node anew when that fails for about 10 s.
6. Files. Android: `onShowFileChooser` for upload; `DownloadListener` for a link, with the app's own HTTP client, which goes through the proxy and opens a new connection after the proxy's 407 (OkHttp does; `HttpURLConnection` and `DownloadManager` failed); a `blob:` has to be read in the page and handed over, because no download API can open it. iOS: `WKDownload` handles links and `blob:` and goes through the proxy by itself; the trial answers the file picker through `runOpenPanelWith` (iOS 18.4 and newer), because nobody can tap it there; the system's own picker was not tried.

**Not needed for a return:** reloading the page, a foreground service, closing the proxy before sleep, keeping sockets alive in the background. Notifications of new messages need another way, because nothing arrives in the background.

## What an emulator and a simulator cannot show

- **iOS sleep.** The simulator suspends the app, but the web page's own process goes on and no socket is reclaimed. A real iPhone may take the sockets of a suspended app away, the proxy's listener too ([TN2277](https://developer.apple.com/library/archive/technotes/tn2277/_index.html)); the trial could only imitate it by closing and opening the proxy around a sleep (6/6 returned in 0.2–1.3 s).
- **Network change.** The emulator's Wi-Fi and mobile data both leave through the same computer, and the simulator uses the Mac's network. Carrier NAT, a change of address, IPv6-only networks and the relay path are untested. Apart from the first seconds after waking the connections ran directly, with a round trip of 2–3 ms.
- Makers' own battery savers, memory pressure, real Doze after hours, the Keychain (the simulator's app is unsigned for it and keeps its key in a file).

On real phones the same page and server will do: the page sends its own report, so only the cases have to be done by hand or with `adb` and `devicectl`. Proposed: one iPhone on the newest iOS and one on the oldest supported, one Pixel and one Samsung; screen locked for 1, 15 and 60 min and over a night; walking out of Wi-Fi range to mobile data and back; airplane mode for 30 s; ten attempts each, with the helper's log kept. The pass mark should be the first message within 10 s of the return in all, and never a page that stays dead.

## Run it

The workflow [Phone connection trial](../../.github/workflows/phone-connection.yml) keeps each run's results, the node's log and pictures as artifacts. A pull request that changes the trial's code runs the short cases in one emulator and one simulator. All cases, with the long sleeps, are started by hand:

```sh
gh workflow run phone-connection.yml --ref <branch> -f cases=full
```

A green job means that every case was measured, not that it went well: `summarize.py` turns the pages' reports into the numbers above. By hand: `ci-android.sh <name> <case>...` with a running emulator, `ci-ios.sh <name> <iOS version> <case>...` on a Mac. The cases are in `drive.py`, and which of them run is in `cases.json`.

| Where                                    | What                                                                                     |
| ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| `../android-tailnet-webview/hostenv`     | the test tailnet, the pages (`connection.html`, `files.html`), the WebSocket and reports |
| `helper-overlay/`                        | commands for the helper, added with `go build -overlay`; `helpers/tailnet` is unchanged  |
| `../android-tailnet-webview/app`, `ios/` | the two trial apps                                                                       |
| `drive.py`, `cases.json`, `summarize.py` | the cases, which of them run, and the evaluation                                         |
