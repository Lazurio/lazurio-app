#!/usr/bin/env bash
# Films the connected phone's screen during a return (QA.md, "How often, and against which limits").
#   qa-film.sh start         starts a film on the phone and comes back at once; it ends by itself after 3 minutes
#   qa-film.sh stop <name>   ends it, brings it to this computer and deletes it on the phone
#   qa-film.sh offset <command that prints date +%s.%N>
#                            measures another clock, for example the Environment's over ssh
#   qa-film.sh clock         shows this computer's time in UTC until Ctrl+C, for a film by another phone
# The phone writes its own time into the picture, and stop says how far that is from this computer's.
# Needs adb and Python 3, and ANDROID_SERIAL when more devices are connected.
set -euo pipefail

on_phone=/sdcard/lazurio-return.mp4
# Outside the repository: a film shows whatever the Chat shows.
films="${LAZURIO_FILMS:-$HOME/lazurio-films}"

runs() { adb shell pidof screenrecord > /dev/null; }

# The other clock answers between two looks at this computer's, so half the time between them is the most
# this can be wrong by. The best of ten.
offset() {
  python3 -c '
import subprocess, sys, time
def look():
    before = time.time()
    other = float(subprocess.check_output(sys.argv[1:]))
    after = time.time()
    return (after - before) / 2, other - (before + after) / 2
error, offset = min(look() for _ in range(10))
print(f"{offset:+.2f} s against this computer, give or take {error + 0.005:.2f} s")' "$@"
}

case "${1:-}" in
  start)
    ! runs || { echo "qa-film: a film already runs; stop it first" >&2; exit 1; }
    # Right after the phone wakes its display is still off for a moment, and the program ends at once with
    # an error and an empty file. So the phone tries again until one film goes on to its own end.
    adb shell "rm -f $on_phone; nohup sh -c 'for i in \$(seq 50); do screenrecord --bugreport --time-limit 180 $on_phone && break; sleep 0.1; done' > /dev/null 2>&1 < /dev/null &"
    # It films only once there is something in the file.
    for _ in $(seq 25); do
      adb shell "[ -s $on_phone ] && pidof screenrecord > /dev/null" && exit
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
    echo -n "phone clock: "
    offset adb shell date +%s.%N
    ;;
  offset)
    shift
    [ $# -gt 0 ] || { echo "qa-film: the command that prints the other clock" >&2; exit 2; }
    offset "$@"
    ;;
  clock)
    exec python3 -c '
import datetime, time
while True:
    print("\r  " + datetime.datetime.now(datetime.timezone.utc).strftime("%H:%M:%S.%f")[:10] + " UTC  ", end="", flush=True)
    time.sleep(0.05)'
    ;;
  *)
    echo "usage: qa-film.sh start | stop <name> | offset <command> | clock" >&2
    exit 2
    ;;
esac
