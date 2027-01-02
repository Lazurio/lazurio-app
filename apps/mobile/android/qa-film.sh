#!/usr/bin/env bash
# Films the connected phone's screen during a return (QA.md, "How often, and against which limits").
#   qa-film.sh start         starts a film on the phone and comes back at once; it ends by itself after 3 minutes
#   qa-film.sh stop <name>   ends it, brings it to this computer and deletes it on the phone
# The phone writes its own time into the picture. Needs adb, and ANDROID_SERIAL when more devices are connected.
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
    ;;
  *)
    echo "usage: qa-film.sh start | stop <name>" >&2
    exit 2
    ;;
esac
