#!/usr/bin/env bash
# Films the connected phone's screen during a return (QA.md, "How often, and against which limits").
#   qa-film.sh start         starts a film on the phone and comes back at once; it ends by itself after 3 minutes
#   qa-film.sh stop <name>   ends it, brings it to this computer and deletes it on the phone
#   qa-film.sh clock         shows this computer's time in UTC until Ctrl+C, for a film by another phone
# The phone writes its own time into the picture, and stop says how far that is from this computer's.
# Needs adb and Python 3, and ANDROID_SERIAL when more devices are connected.
set -euo pipefail

on_phone=/sdcard/lazurio-return.mp4
# Outside the repository: a film shows whatever the Chat shows.
films="${LAZURIO_FILMS:-$HOME/lazurio-films}"

runs() { adb shell pidof screenrecord > /dev/null; }

case "${1:-}" in
  start)
    ! runs || { echo "qa-film: a film already runs; stop it first" >&2; exit 1; }
    adb shell "rm -f $on_phone; nohup screenrecord --bugreport --time-limit 180 $on_phone > /dev/null 2>&1 < /dev/null &"
    for _ in 1 2 3 4 5; do
      runs && exit
      sleep 0.2
    done
    echo "qa-film: the phone does not film its screen" >&2
    exit 1
    ;;
  stop)
    name="${2:?a name for the film}"
    adb shell "pkill -INT screenrecord || true"
    # The file is whole only once the program has ended.
    for _ in $(seq 50); do
      runs || break
      sleep 0.2
    done
    mkdir -p "$films"
    chmod 700 "$films"
    film="$films/$name-$(date -u +%Y%m%dT%H%M%SZ).mp4"
    adb pull "$on_phone" "$film" > /dev/null
    adb shell rm "$on_phone"
    [ -s "$film" ] || { echo "qa-film: the film is empty" >&2; exit 1; }
    echo "$film"
    # The phone answers between two looks at this computer's clock, so half the time between them is the
    # most this can be wrong by. The best of ten.
    python3 -c '
import subprocess, time
def look():
    before = time.time()
    phone = float(subprocess.check_output(["adb", "shell", "date +%s.%N"]))
    after = time.time()
    return (after - before) / 2, phone - (before + after) / 2
error, offset = min(look() for _ in range(10))
print(f"phone clock: {offset:+.2f} s against this computer, give or take {error:.2f} s")'
    ;;
  clock)
    exec python3 -c '
import datetime, time
while True:
    print("\r  " + datetime.datetime.now(datetime.timezone.utc).strftime("%H:%M:%S.%f")[:10] + " UTC  ", end="", flush=True)
    time.sleep(0.05)'
    ;;
  *)
    echo "usage: qa-film.sh start | stop <name> | clock" >&2
    exit 2
    ;;
esac
