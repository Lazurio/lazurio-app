#!/usr/bin/env bash
# Opens "Výsledek zkoušky" in the trial app on the connected phone, prints its text and goes back.
# The app must be in front. Needs adb, Python 3 and ANDROID_SERIAL when more devices are connected.
set -euo pipefail

# Prints the text of the first thing on the screen whose text begins with $1.
look() {
  adb exec-out uiautomator dump /dev/tty 2> /dev/null | PYTHONUTF8=1 python3 -c '
import re, sys, xml.etree.ElementTree as tree
found = re.search(r"<\?xml.*</hierarchy>", sys.stdin.read(), re.S)
for node in tree.fromstring(found.group(0).encode()).iter("node") if found else []:
    if (node.get("text") or "").startswith(sys.argv[1]):
        print(node.get("text"))
        sys.exit()
sys.exit(1)' "$1"
}

patiently() {
  for _ in 1 2 3 4 5 6 7 8; do
    look "$1" && return
    sleep 1
  done
  echo "qa-result: \"$1\" is not on the screen; open the trial app and try again" >&2
  exit 1
}

# A finger rests at the app's top edge, below the system's bar. What was set comes after the phone's own.
width="$(adb shell wm size | tr -d '\r' | sed -n 's/.*: \([0-9]*\)x.*/\1/p' | tail -1)"
density="$(adb shell wm density | tr -d '\r' | sed -n 's/.*: //p' | tail -1)"
adb shell input swipe $((width / 2)) $((60 * density / 160)) $((width / 2)) $((60 * density / 160)) 3500
patiently "Výsledek zkoušky Lazurio App"
adb shell input keyevent BACK
