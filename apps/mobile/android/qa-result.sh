#!/usr/bin/env bash
# Opens "Výsledek zkoušky" in the trial app on the connected phone, prints its text and goes back.
# The app must be in front. Needs adb, Python 3 and ANDROID_SERIAL when more devices are connected.
set -euo pipefail

# Prints the text of the first thing on the screen whose text or description begins with $1, or the
# middle of it when $2 is "where".
look() {
  adb exec-out uiautomator dump /dev/tty 2> /dev/null | PYTHONUTF8=1 python3 -c '
import re, sys, xml.etree.ElementTree as tree
wanted, what = sys.argv[1:]
found = re.search(r"<\?xml.*</hierarchy>", sys.stdin.read(), re.S)
for node in tree.fromstring(found.group(0).encode()).iter("node") if found else []:
    if (node.get("text") or node.get("content-desc") or "").startswith(wanted):
        left, top, right, bottom = map(int, re.findall(r"-?\d+", node.get("bounds")))
        print(f"{(left + right) // 2} {(top + bottom) // 2}" if what == "where" else node.get("text"))
        sys.exit()
sys.exit(1)' "$1" "$2"
}

patiently() {
  for _ in 1 2 3 4 5 6 7 8; do
    look "$@" && return
    sleep 1
  done
  echo "qa-result: \"$1\" is not on the screen; open the trial app and try again" >&2
  exit 1
}

where="$(patiently "Výsledek zkoušky" where)"
adb shell input tap $where
patiently "Výsledek zkoušky Lazurio App" text
adb shell input keyevent BACK
