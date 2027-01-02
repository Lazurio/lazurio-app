# Trial on a real phone

For the person or agent who runs the trial. You need no other context. The trial answers one question: does the web Chat in the app come back by itself, and how fast, after the phone slept, changed its network or ended the app?

Report each run as one comment in the pull request, with the template in [`QA-RESULT.md`](QA-RESULT.md). Never put addresses, host names, accounts, keys or pictures of content there.

## What only a person can do

Ask for these ahead. Nobody types a password, a code or an account through adb, and none of it belongs in the record.

| Step                                                          | Who                                       |
| ------------------------------------------------------------- | ----------------------------------------- |
| Allow USB debugging and confirm this computer                 | the phone's holder                        |
| Unlock the phone, when it has a PIN                           | the phone's holder                        |
| Sign in, once, in the window of the browser                   | the person whose Lazurio account it is    |
| Approve the phone in the Organization's network               | an Admin of the Organization              |
| Take the phone's access away, and give it back                | an Admin of the Organization              |
| Pull the cable out for the night, and put it back             | someone at the phone                      |
| Choose a file, and say in the Chat that the test writes there | someone who may write to that Environment |

## Before you begin

The computer needs `adb` (Android SDK platform-tools), JDK 17 or newer, the Android SDK's build-tools, `gh`, Python 3 and `ffmpeg`. `sign-trial.sh` says what is missing.

1. List the phones. There must be **exactly one line, and it must be the phone meant for this trial**. If anything else is connected, an emulator included, stop and disconnect it.

   ```sh
   adb devices -l
   ```

2. Keep its serial number in this terminal, so that no command can reach another phone. Compare the model with what you were told.

   ```sh
   export ANDROID_SERIAL=<serial number from the list>
   ```

   <!-- emulator: phone -->

   ```sh
   adb shell getprop ro.product.model
   adb shell getprop ro.build.version.release
   adb shell getprop ro.build.version.sdk
   ```

   The last number must be 30 or more.

3. Write down how the phone was set up, to put it back afterwards.

   <!-- emulator: before -->

   ```sh
   adb shell settings get global airplane_mode_on
   adb shell settings get global wifi_on
   adb shell settings get global mobile_data
   adb shell settings get system screen_off_timeout
   adb shell dumpsys battery | grep level
   adb shell pm list packages io.lazurio.app.trial
   ```

   The last command prints nothing, unless an earlier build of this trial is there.

## Install

1. Take the run and its SHA-256 from the pull request, and download the unsigned app of that run.

   ```sh
   gh run download <run id> --repo Lazurio/lazurio-app --name lazurio-app-trial-unsigned --dir trial
   ```

2. Sign it with this computer's key. The first run makes the key in `~/.lazurio-app-trial`. **Keep that folder**: only the same key lets the next build update the app without a new sign-in.

   ```sh
   apps/mobile/android/sign-trial.sh trial
   ```

   The unsigned SHA-256 it prints must be the one in the pull request. Write down both.

3. Install it. The same command updates an earlier build that was signed with the same key, and the sign-in stays. When the phone refuses it with `INSTALL_FAILED_UPDATE_INCOMPATIBLE`, the keys differ: stop, and sign it with the key of the build that is there. Removing the app would remove the sign-in too.

   ```sh
   adb install -r trial/lazurio-app-trial-<run>.apk
   ```

4. Open the app and let the person sign in and the Admin approve the phone. Until then the app says "Nejde se připojit", with the device's name and comparison code, which have to be the ones the Admin sees. It opens the Environment by itself afterwards. A person in more Organizations needs the approval of each one's Admin, and the Environments of one do not wait for the other.

   The person signs in **once**. Write down what they had to do: which way they chose (Google, Apple, a passkey, a password), whether the app offered "Otevřít v prohlížeči", which it should not, whether the window closed by itself, and whether a page asked for a sign-in afterwards, which it should not.

   No test can try a passkey, so a person with one saved for GitHub does, on a phone with a screen lock:

   1. In the sign-in's window, choose **Sign in with a passkey** on GitHub's page.
   2. The phone offers the passkey. Confirm it with a finger, the face or the screen lock. One saved on another phone comes with a QR code, which that phone scans; both need Bluetooth on.
   3. The window closes by itself and the Overview opens without another sign-in.

   When the phone offers no passkey, write down what it showed and which browser is its default one.

   <!-- emulator: open -->

   ```sh
   adb shell am start -W -n io.lazurio.app.trial/io.lazurio.app.shell.MainActivity
   ```

5. Open the Chat of the Environment and leave it open for every test below.

## The tests

After each test look at three things: the Chat shows new messages without a reload, nobody had to sign in again, and "Výsledek zkoušky" has a new line for the test. Nothing on the screen tells of it: rest a finger at the top edge of the app, just below the system's bar, for three seconds. This prints its text:

<!-- emulator: result -->

```sh
apps/mobile/android/qa-result.sh
```

A return counts as measured only when the line says "první data za". The Chat asks the Environment by itself, so wait a few seconds before you read it. "Staré spojení" means that a connection from before the test went on; "nové spojení" is the first one opened after it.

After a return the app also makes one attempt of its own, and the line ends with what it found:

- "vlastní pokus App: spojení za …": the way was open after that time.
- "POJISTKA: uzel spuštěn znovu za …, spojení za …": there was no way for 10 seconds, so the app started its network part anew, and then it got through. The page comes back either way, so nobody would notice: **write down every line with this word.** The top of the result counts them ("Pojistka zasáhla").
- "spojení ani potom": the new start did not help either. Write down what the phone was doing.
- Neither: the last page was not one of an Environment, or the app was left again before it knew.

Take the numbers from the line of each test, not from the summary at the top ("První data po návratu"). The summary counts every return, also the ones from the browser during the first sign-in, which wait for the person. "Pryč" starts when the window is gone from the screen.

### How often, and against which limits

One good return says little, so the plan asks for more, and **every attempt goes into the result, the bad ones too**. The limits are proposed; the product owner confirms them after seeing the numbers.

| What                                                | Attempts              | Proposed limit                                                               |
| --------------------------------------------------- | --------------------- | ---------------------------------------------------------------------------- |
| One minute asleep                                   | 10                    | the first message within 10 s of the return, in every attempt                |
| A quarter of an hour in Doze                        | 10                    | the same                                                                     |
| An hour in Doze                                     | 10                    | the same                                                                     |
| Wi-Fi to mobile data, and back                      | 10 each way           | the first message within 10 s of the network's return, in every attempt      |
| Airplane mode for 30 s                              | 10                    | the same                                                                     |
| A night with the Chat open                          | 3                     | the first message within 10 s of the return, in every attempt                |
| A night without the app, on the same phone          | 1, better 3           | with the app at most 3 percentage points more battery                        |
| Memory after an hour of work, and after ten returns | 1 series of 5 numbers | the system never ends the app in front, and the memory no longer grows       |
| Messages over all of it                             | all                   | none is lost and none comes twice; no page that does not come back by itself |

**The first message and the first data are two numbers, and the limit counts for the message.** The app measures the first data itself: the first byte from the Environment after the return. It cannot see a message, so each return is filmed. The blocks of the tests start and stop the film; the night has no cable and is filmed by another phone.

1. **Lines to wait for.** In an Environment for tests only, as a film shows whatever the Chat shows, give an agent a task that keeps writing short lines, each with a number and the time from `date -u +%T.%N`. Check on a computer how far apart they come, and write the longest gap down. Above two seconds the lines are too slow for this test.
2. **One clock.** After a return the Chat also shows lines that were written while the phone was away. Only a line **surely written after the return** counts. The lines carry the Environment's time and the film the phone's, so measure both against this computer's clock:
   - **The Environment**, before and after each round: `apps/mobile/android/qa-film.sh offset ssh ENVIRONMENT date +%s.%N`. It needs a way into that Environment by ssh. Without one the lines cannot be placed, and the round does not count.
   - **The phone**, at every film: `qa-film.sh stop` prints it.

   Each line says how far the clock is from this computer's and what it can be wrong by at most ("give or take"). When the two measurements of the Environment differ by more than their "give or take", a clock was moved in between: repeat the round.

3. **The film.** `qa-film.sh stop` prints where the film is on this computer, in `~/lazurio-films`, and has already deleted it on the phone. The phone's own time is in the picture.
4. **Reading it.** This makes two pictures for each second:

   ```sh
   ffmpeg -i FILM.mp4 -vf fps=2 FILM-%03d.png
   ```

   - **The return** is the first picture with the app in front, or with the network's sign back. It really happened up to half a second earlier.
   - **From when a line counts:** the phone's time in that picture, minus the phone's offset, plus the Environment's offset, plus both "give or take".
   - **The first message** is the first picture with a line whose own time is later than that. The time between the two pictures is the number to write down, next to the app's "první data za" of the same return.

5. **How exact it is.** The rule above can only pick a later line than the real first one, never one from before the return. So the number is too large by up to the gap between two lines and the clocks' errors, and too small by at most the 0.5 s between two pictures. **A return is within the limit when its number plus 0.5 s is at most 10 s.** A larger one that would be within it without the gap and the errors is not decided: repeat it with faster lines.
6. **Afterwards** delete everything: `rm -r ~/lazurio-films`.

The numbers of the lines also show whether a message was lost or came twice.

Between two attempts use the Chat for a minute, so that each begins with a connection that works. Run the block of a test again for each attempt. Write the numbers down as you go: the app's own record keeps them, but a new installation starts it anew.

### 1. One minute asleep

<!-- emulator: sleep-minute -->

```sh
adb shell input keyevent SLEEP
sleep 60
adb shell input keyevent WAKEUP
apps/mobile/android/qa-film.sh start
adb shell wm dismiss-keyguard
sleep 30
apps/mobile/android/qa-film.sh stop sleep-minute
```

A phone with a PIN stays locked after `dismiss-keyguard`: the holder unlocks it within those 30 seconds, and the return begins there.

### 2. A quarter of an hour in Doze

A phone on a cable never dozes by itself, so the first commands make it believe that it runs on its battery and put it to sleep at once.

<!-- emulator: sleep-doze -->

```sh
adb shell dumpsys battery unplug
adb shell input keyevent SLEEP
adb shell dumpsys deviceidle enable
adb shell dumpsys deviceidle force-idle
sleep 900
adb shell dumpsys deviceidle get deep
adb shell dumpsys deviceidle unforce
adb shell dumpsys battery reset
adb shell input keyevent WAKEUP
apps/mobile/android/qa-film.sh start
adb shell wm dismiss-keyguard
sleep 30
apps/mobile/android/qa-film.sh stop sleep-doze
```

`get deep` must print `IDLE`. If it prints anything else, the phone was not in Doze: write that down.

**For the hour** run the same block with `sleep 3600` instead of `sleep 900`.

### 3. A night

The real thing, without a cable, and the test the safety net was made for. The build must know it: its result has the line "Pojistka zasáhla" at the top. Builds up to 9 have not, and a night with one of them says nothing about this one. Charge the phone above 60 % first and leave the Chat open.

<!-- emulator: night-before -->

```sh
adb shell dumpsys batterystats --reset
adb shell dumpsys battery | grep level
adb shell input keyevent SLEEP
```

Someone pulls the cable out. In the morning, at least seven hours later and with the lines of step 1 running again:

1. This computer stands beside the phone and shows its time: `apps/mobile/android/qa-film.sh clock`. Nothing touches the phone yet. A cable or a command would wake it early and spoil the test.
2. The holder films the locked phone **and that clock in one picture** with the camera of another phone, so that the lines of the Chat and the clock can both be read.
3. They unlock the phone and keep filming for 30 seconds without touching it.
4. Only then they put the cable back.

Read the film as above, picture by picture. The time of the return is the computer's clock in the first picture with the app in front, so a line counts from that time plus the Environment's offset, its "give or take" and 0.1 s for the clock on the screen. The phone's clock does not matter here, and instead of 0.5 s the time between two pictures of the film is added to the number. It stays on the other phone and is deleted there, also from its bin, once the numbers are written down.

<!-- emulator: night-after -->

```sh
adb shell input keyevent WAKEUP
adb shell wm dismiss-keyguard
adb shell dumpsys battery | grep level
adb shell dumpsys batterystats --charged io.lazurio.app.trial | grep -m 5 -E 'Estimated power|Discharge|Uid u0a'
```

The line of the return says how long the phone really slept ("z toho spánek telefonu") and whether the safety net acted.

**The night to compare with** is the same phone in the same place, with the same other apps and about as long, but the app is stopped the whole time. Without this night the battery of the others says nothing. In the evening:

<!-- emulator: night-without-before -->

```sh
adb shell am force-stop io.lazurio.app.trial
adb shell dumpsys batterystats --reset
adb shell dumpsys battery | grep level
adb shell 'pidof io.lazurio.app.trial || echo stopped'
adb shell input keyevent SLEEP
```

It must print `stopped`. Someone pulls the cable out, and nobody opens the app or its notification. In the morning the cable goes back first, and only the last command starts the app again:

<!-- emulator: night-without-after -->

```sh
adb shell 'pidof io.lazurio.app.trial || echo stopped'
adb shell dumpsys battery | grep level
adb shell input keyevent WAKEUP
adb shell wm dismiss-keyguard
adb shell am start -W -n io.lazurio.app.trial/io.lazurio.app.shell.MainActivity
```

If it prints a number instead of `stopped`, the app ran and the night does not count. What counts is the drop of the level per hour asleep.

### 4. Wi-Fi and mobile data

The phone needs a SIM with data. Keep the app in front and the screen on.

<!-- emulator: network -->

```sh
apps/mobile/android/qa-film.sh start
adb shell svc wifi disable
sleep 30
adb shell svc wifi enable
sleep 30
apps/mobile/android/qa-film.sh stop network
```

There must be two new lines under "Změny sítě", "mobilní data" and "Wi-Fi", each with its first data.

### 5. Airplane mode

<!-- emulator: airplane -->

```sh
apps/mobile/android/qa-film.sh start
adb shell cmd connectivity airplane-mode enable
sleep 30
adb shell cmd connectivity airplane-mode disable
sleep 30
apps/mobile/android/qa-film.sh stop airplane
```

While it is on, a label over the top of the page says "Bez připojení" and the page stays. If the phone refuses the command, switch the mode by hand and write that down.

### 6. The system ends the app

`am kill` ends the process the way the system does when it needs memory, and only while the app is in the background.

<!-- emulator: kill -->

```sh
adb shell input keyevent HOME
sleep 15
adb shell am kill io.lazurio.app.trial
adb shell 'pidof io.lazurio.app.trial || echo ended'
adb shell am start -W -n io.lazurio.app.trial/io.lazurio.app.shell.MainActivity
```

The fourth command must print `ended`. If it prints a number, the system still held the app: wait a minute in the background and try again. The app must come back to the same page of the Chat. The new line is under "Spuštění App". Android notes this end as "ukončil ji člověk (kód 10)", because a command asked for it; an end by the system itself has another code.

### 7. Force stop

This is what "Vynutit ukončení" in the phone's settings does, and it is a test of its own: after it the system also forgets where the app was, but the app does not. It must come back to the same page of the Chat, and the sign-in must stay.

<!-- emulator: force-stop -->

```sh
adb shell am force-stop io.lazurio.app.trial
adb shell am start -W -n io.lazurio.app.trial/io.lazurio.app.shell.MainActivity
```

### 8. A file there and back

Use only the file made here, which holds nothing.

<!-- emulator: file -->

```sh
head -c 10000000 /dev/urandom > lazurio-trial-file.bin
adb push lazurio-trial-file.bin /sdcard/Download/lazurio-trial-file.bin
```

On the phone, attach the file to a message in the Chat and send it. Then open the file from the Chat, save it under the name `lazurio-trial-back.bin` in Downloads, and compare the two. The sums must be the same.

```sh
adb shell sha256sum /sdcard/Download/lazurio-trial-file.bin /sdcard/Download/lazurio-trial-back.bin
```

If the Chat hands the file over as one the page made itself, the app says "Tento soubor aplikace zatím uložit neumí". That is a known limit: write it down as the result.

### 9. Access taken away

Do this last, because the phone has to be approved again afterwards. Keep the Chat open and in front.

1. The Admin removes the phone from the Organization's network and notes the time in UTC to the second. Compare the phone's clock with it:

   <!-- emulator: clock -->

   ```sh
   adb shell date -u +%H:%M:%S
   ```

2. Leave the Chat in front for six minutes, with the screen on, and read the result. "Poslední přijatý bajt z Prostředí" is the last moment the phone still got data. Report the difference between the two times, and what the app shows: it should say "Připojte se k Lazuriu" and do nothing by itself. An Environment of another Organization still opens. A tap on "Připojit" then connects the phone without a sign-in, and the Admin has to approve it again.

### 10. Memory and battery

Five times with the Chat in front: right after the start, after the fifth and after the tenth return of test 1, after an hour of work in the Chat, and after one more hour. Once more after ten minutes in the background. One high number is no fault; a number that rises at each step is one.

<!-- emulator: memory -->

```sh
adb shell dumpsys meminfo io.lazurio.app.trial | grep -E 'TOTAL PSS|TOTAL RSS|TOTAL:'
adb shell dumpsys meminfo | grep -m 3 -i sandboxed_process
adb shell dumpsys battery | grep level
```

The first line is the app with its network part, the second the process of the page. The result's section "Paměť a baterie při odchodu a návratu" holds the app's memory and the battery for each time away.

## Put the phone back

Run this even after a test that failed half way.

<!-- emulator: put-back -->

```sh
adb shell dumpsys deviceidle unforce
adb shell dumpsys battery reset
adb shell cmd connectivity airplane-mode disable
adb shell svc wifi enable
adb shell svc data enable
adb shell rm -f /sdcard/Download/lazurio-trial-file.bin /sdcard/Download/lazurio-trial-back.bin
rm -f lazurio-trial-file.bin
```

Compare airplane mode, Wi-Fi, mobile data and the screen's timeout with what you wrote down, and set back whatever differs.

Leave the app installed as long as the trial goes on, because removing it also removes the sign-in. After the whole trial:

```sh
adb uninstall io.lazurio.app.trial
```

Then ask the Admin to remove the phone from the Organization's network, and the holder to switch USB debugging off.

## What the emulator already checked, and what it could not

The workflow runs every marked block of this guide in an emulator, with short waits, against a test network. There it also takes the proxy's port away from the app, keeps the Environment unreachable until the safety net acts, and lets a page answer only after 17 seconds. It cannot tell:

- how a real phone sleeps through a night, whether its node gets stuck then, and how its maker's own battery saver ends apps;
- how a mobile network behaves: its delays, its address translation, and whether the node finds a direct way there;
- the battery used, and the memory on a phone with less of it;
- the real sign-in, the Admin's approval and the real Chat, its files included;
- a phone with an ARM processor: the emulator runs a build for another one, from the same source.
