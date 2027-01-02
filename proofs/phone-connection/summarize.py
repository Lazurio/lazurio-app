#!/usr/bin/env python3
"""Prints one table row per case from the results of drive.py: summarize.py results.jsonl..."""
import collections
import json
import sys


def span(values):
    values = [v for v in values if v is not None]
    if not values:
        return "–"
    shown = [f"{v / 1000:.1f}" for v in (min(values), max(values))]
    return f"{shown[0]} s" if shown[0] == shown[1] else f"{shown[0]}–{shown[1]} s"


def main():
    groups = collections.defaultdict(list)
    for name in sys.argv[1:]:
        with open(name) as file:
            for line in file:
                result = json.loads(line)
                groups[(result["platform"], result["phone"].split(",")[0], result["case"])].append(result)
    print("| Phone | Case | Runs | plain: still open | plain: first round trip | chat: connections "
          "| chat: first round trip | chat: longest gap | messages lost on the wire, plain / chat |")
    print("| --- | --- | --- | --- | --- | --- | --- | --- | --- |")
    for (_, phone, case), runs in sorted(groups.items()):
        measured = [r for r in runs if r.get("lanes")]
        if not measured:
            print(f"| {phone} | {case} | {len(runs)} | not a connection case or not measured | | | | | |")
            continue
        lanes = {name: [r["lanes"][name] for r in measured if name in r["lanes"]] for name in ("plain", "chat")}
        moments = list(dict.fromkeys(m for r in measured for m in r["lanes"]["plain"]["after"]))
        if "visible" in moments:
            moments = ["visible"]

        def after(name):
            return "<br>".join(
                f"{m}: {span([l['after'].get(m, {}).get('round_trip_ms') for l in lanes[name]])}"
                f" ({sum(l['after'].get(m, {}).get('round_trip_ms') is not None for l in lanes[name])}/{len(measured)})"
                for m in moments) or "–"

        print(f"| {phone} | {case} | {len(measured)}/{len(runs)} "
              f"| {sum(not l['ends'] and l.get('silent_at_end_s', 99) < 5 for l in lanes['plain'])}/{len(measured)} "
              f"| {after('plain')} | {'/'.join(str(l['connections']) for l in lanes['chat'])} | {after('chat')} "
              f"| {span([l.get('longest_gap_ms') for l in lanes['chat']])} "
              f"| {sum(l.get('missing_sent_but_lost', 0) for l in lanes['plain'])} / "
              f"{sum(l.get('missing_sent_but_lost', 0) for l in lanes['chat'])} |")


if __name__ == "__main__":
    main()
