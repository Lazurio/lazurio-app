#!/usr/bin/env bash
# Opens "Výsledek zkoušky" in the trial app on the connected phone, prints its text and goes back.
# The app must be in front. Needs adb, Python 3 and ANDROID_SERIAL when more devices are connected.
set -euo pipefail

# Prints the text of the first thing on the screen whose text begins with $1, or with "web view" the
# middle of the page's top edge.
look() {
  adb exec-out uiautomator dump /dev/tty 2> /dev/null | PYTHONUTF8=1 python3 -c '
import re, sys, xml.etree.ElementTree as tree
found = re.search(r"<\?xml.*</hierarchy>", sys.stdin.read(), re.S)
for node in tree.fromstring(found.group(0).encode()).iter("node") if found else []:
    if sys.argv[1] == "web view" and node.get("class") == "android.webkit.WebView":
        left, top, right, _ = map(int, re.findall(r"-?\d+", node.get("bounds")))
        print((left + right) // 2, top + 20)
        sys.exit()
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
  echo "qa-result: no $1 on the screen; open a page in the trial app and try again" >&2
  exit 1
}

# A finger rests at the top edge of the page for three seconds.
place="$(patiently "web view")"
adb shell input swipe $place $place 3500
patiently "Výsledek zkoušky Lazurio App"
adb shell input keyevent BACK
