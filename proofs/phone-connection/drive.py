#!/usr/bin/env python3
"""Drives the connection trial on one phone and measures it (README.md).

    drive.py --platform android|ios [--udid <simulator>] --out out --name <prefix> case[:option=value,...] ...

A phone has to run already with the trial's app installed (ci-android.sh, ci-ios.sh). Each round of
a case is a run of its own: a fresh start of the app and a fresh page, on the node that an earlier
run left. Nothing here decides pass or fail; a case that breaks is a result like any other.
"""
import argparse
import json
import os
import re
import statistics
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

API = "http://127.0.0.1:18090"
HOST = "https://lazurio-example.proof.lazurio.io"


def now():
    return int(time.time() * 1000)


def say(line):
    print(f"[{time.strftime('%H:%M:%S')}] {line}", flush=True)


def shell(*command, check=False, timeout=60):
    try:
        done = subprocess.run(command, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        say(f"timed out: {' '.join(command)}")
        return ""
    if check and done.returncode != 0:
        raise RuntimeError(f"{' '.join(command)}: {done.stdout}{done.stderr}")
    return (done.stdout + done.stderr).strip()


def api(path, post=False):
    request = urllib.request.Request(API + path, method="POST" if post else "GET")
    with urllib.request.urlopen(request, timeout=10) as answer:
        return json.load(answer)


def mark(run, name):
    return api(f"/mark?run={run}&name={name}", post=True)["at"]


def until(condition, seconds, every=0.25):
    end = time.time() + seconds
    while time.time() < end:
        value = condition()
        if value:
            return value
        time.sleep(every)
    return None


class Android:
    package = "io.lazurio.app.proof"
    name = "android"

    def __init__(self, _):
        self.version = "Android " + self.adb("getprop", "ro.build.version.release")
        found = re.search(r"com\.google\.android\.webview.*?versionName=(\S+)",
                          self.adb("dumpsys", "package", "com.google.android.webview"), re.S)
        webview = re.search(r"versionName=(\S+)", self.adb("dumpsys", "package", "com.google.android.webview"))
        self.version += ", WebView " + (found or webview).group(1) if (found or webview) else ""

    def adb(self, *command, **options):
        return shell("adb", "shell", *command, **options)

    def start(self, page, options, fresh=True):
        self.adb("logcat", "-c")
        if fresh:
            self.adb("am", "force-stop", self.package)
            for name in ("app", "helper"):
                self.adb("run-as", self.package, "rm", "-f", f"files/standstill-{name}.txt")
        extras = []
        for key, value in options.items():
            extras += ["--ez", key, "true" if value else "false"]
        self.adb("am", "start", "-n", f"{self.package}/.ConnectionActivity", "--es", "page", f"'{page}'", *extras)

    def stop(self):
        self.adb("am", "force-stop", self.package)

    def command(self, do, value=None):
        extra = ["--es", "with", f"'{value}'"] if value is not None else []
        self.adb("am", "broadcast", "-a", "io.lazurio.app.proof.TRIAL", "-p", self.package, "--es", "do", do, *extra)

    def background(self):
        self.adb("input", "keyevent", "KEYCODE_HOME")

    def foreground(self):
        self.adb("am", "start", "-n", f"{self.package}/.ConnectionActivity")

    def tap(self):
        width, height = map(int, re.findall(r"(\d+)x(\d+)", self.adb("wm", "size"))[-1])
        self.adb("input", "tap", str(width // 2), str(height // 2))

    def log(self):
        return shell("adb", "logcat", "-d", "-v", "epoch", "-s", "LazurioTrial:*", "LazurioTailnet:*")

    def standstill(self):
        result = {}
        for name in ("app", "helper"):
            text = self.adb("run-as", self.package, "cat", f"files/standstill-{name}.txt")
            result[name] = [(int(b) - int(a)) // 1000 for a, b in re.findall(r"^(\d+) (\d+)$", text, re.M)]
        return result

    def picture(self, file):
        with open(file, "wb") as out:
            subprocess.run(["adb", "exec-out", "screencap", "-p"], stdout=out, check=False)

    def evidence(self):
        """What the system did with the app's processes while it was away."""
        lines = [line.strip() for line in self.adb("dumpsys", "activity", "processes", self.package).splitlines()
                 if re.search(r"frozen|curProcState|setProcState|procStateMemTracker|cached=", line, re.I)]
        return {"processes": self.adb("ps", "-A", "-o", "PID,PPID,S,NAME").count("lazurio"),
                "states": lines[:8]}


class Ios:
    package = "io.lazurio.app.trial"
    name = "ios"

    def __init__(self, udid):
        self.udid = udid
        devices = json.loads(shell("xcrun", "simctl", "list", "devices", "-j"))["devices"]
        self.version = next(runtime.split("SimRuntime.")[1].replace("-", " ", 1).replace("-", ".")
                            for runtime, items in devices.items() if any(d["udid"] == udid for d in items))
        self.pid = None
        # A simulator that says it has booted may leave every command waiting for minutes on a busy
        # computer. The trial begins once it finds the app and has started one, Settings.
        for command in (("get_app_container", udid, self.package, "data"), ("launch", udid, "com.apple.Preferences")):
            if not until(lambda: re.search(r"^/|: \d+$", shell("xcrun", "simctl", *command)), 900, 5):
                raise RuntimeError(f"the simulator does not answer: {command[0]}")

    @property
    def documents(self):
        return Path(shell("xcrun", "simctl", "get_app_container", self.udid, self.package, "data")) / "Documents"

    def start(self, page, options, fresh=True):
        self.stop()
        folder = self.documents
        for name in ("log.txt", "commands.txt", "standstill-helper.txt"):
            (folder / name).unlink(missing_ok=True)
        arguments = [f"page={page}"] + [f"{key}={int(value) if isinstance(value, bool) else value}"
                                        for key, value in options.items()]
        self.launch(*arguments)

    def launch(self, *arguments):
        answer = shell("xcrun", "simctl", "launch", self.udid, self.package, *arguments)
        found = re.search(r": (\d+)$", answer)
        self.pid = int(found.group(1)) if found else None
        return self.pid

    def stop(self):
        shell("xcrun", "simctl", "terminate", self.udid, self.package)

    def command(self, do, value=None):
        with open(self.documents / "commands.txt", "a") as file:
            file.write(do + (f" {value}" if value is not None else "") + "\n")

    def background(self):
        shell("xcrun", "simctl", "launch", self.udid, "com.apple.Preferences")

    def foreground(self):
        before = self.pid
        if self.launch() != before:
            say(f"the app was started anew: {before} -> {self.pid}")

    def tap(self):
        self.command("tap")

    def log(self):
        file = self.documents / "log.txt"
        return file.read_text(errors="replace") if file.exists() else ""

    def standstill(self):
        file = self.documents / "standstill-helper.txt"
        helper = re.findall(r"^(\d+) (\d+)$", file.read_text(), re.M) if file.exists() else []
        return {"app": [int(ms) // 1000 for ms in re.findall(r"stood still for (\d+) ms", self.log())],
                "helper": [(int(b) - int(a)) // 1000 for a, b in helper]}

    def picture(self, file):
        shell("xcrun", "simctl", "io", self.udid, "screenshot", str(file))

    def evidence(self):
        return {"process": shell("ps", "-o", "pid,stat,time", "-p", str(self.pid)).splitlines()[-1:]}


class Trial:
    def __init__(self, phone, out, prefix):
        self.phone, self.out, self.prefix = phone, out, prefix
        self.results = []

    # -- running ----------------------------------------------------------------------------------

    def begin(self, case, number, path="/connection", query="", **options):
        self.run = f"{self.prefix}-{case}-{number}"
        self.case, self.number, self.path = case, number, path
        say(f"=== {self.run}")
        self.started = mark(self.run, "start")
        self.phone.start(f"{HOST}{path}?run={self.run}{query}", options)
        return self.run

    def lanes(self):
        """Lanes of the newest page by name."""
        lanes = api(f"/state?run={self.run}")["run"]["lanes"]
        pages = {}
        for key, lane in lanes.items():
            page, name = key.split("/")
            pages.setdefault(page, {})[name] = lane
        return max(pages.values(), key=lambda p: max(c["openedAt"] for l in p.values() for c in l["conns"]), default={})

    def alive(self, since, lane="chat"):
        """The lane brought a message after `since`: the server's clock of the first look that saw it."""
        found = self.lanes().get(lane)
        return found["lastClientAt"] if found and found["lastClientAt"] > since else None

    def heard(self, since, lane):
        """The page itself got a message on the lane after `since`. The server may hear a phone again
        long before the phone hears the server: each side sends again on its own TCP schedule."""
        for report in self.pages()[-1:]:
            offset = report["clock"].get("offset") or 0
            for one in report["lanes"]:
                if one["name"] == lane and one["received"] and one["received"][-1] + offset > since:
                    return True
        return False

    def ended(self, lane):
        return any("ended" in conn for report in self.pages()[-1:] for one in report["lanes"]
                   if one["name"] == lane for conn in one["conns"])

    def connected(self, seconds=120):
        if until(lambda: self.alive(self.started) and self.alive(self.started, "plain"), seconds):
            return True
        say("the page did not connect")
        self.save(note="the page did not connect")
        return False

    def helper(self, line):
        """One command to the helper through the app, and its answer."""
        before = self.phone.log().count("helper answered: ")
        self.phone.command("helper", line)
        answers = until(lambda: (found := re.findall(r"helper answered: (.*)", self.phone.log()))
                        and len(found) > before and found, 15)
        try:
            return json.loads(answers[-1]) if answers else {"error": "no answer"}
        except json.JSONDecodeError:
            return {"error": answers[-1]}

    # -- measuring --------------------------------------------------------------------------------

    def pages(self):
        reports = []
        for file in (self.out / "tailnet" / "runs").glob(f"{self.run}.*.page.json"):
            try:
                reports.append(json.loads(file.read_text()))
            except (json.JSONDecodeError, FileNotFoundError):
                continue  # The page is writing it right now.
        return sorted(reports, key=lambda report: report["at"])

    def fresh_report(self, seconds=20):
        """Waits for a report the page wrote after this moment; a page without a way out gives none."""
        since = time.time()
        folder = self.out / "tailnet" / "runs"
        return until(lambda: any(f.stat().st_mtime > since + 0.5 for f in folder.glob(f"{self.run}.*.page.json")),
                     seconds)

    def measure(self, moments=()):
        if self.path != "/connection":
            return {}  # The page of the files reports to the server, and files() saves that.
        reports = self.pages()
        if not reports or {lane["name"] for lane in reports[-1]["lanes"]} != {"plain", "chat"}:
            raise RuntimeError("no report of both connections from the page")
        report = reports[-1]
        offset = report["clock"].get("offset") or 0
        lanes = {key.split("/")[1]: lane for key, lane in api(f"/state?run={self.run}")["run"]["lanes"].items()
                 if key.startswith(report["page"])}
        shown = {}
        for lane in report["lanes"]:
            numbers, arrivals = lane["received"][::2], [t + offset for t in lane["received"][1::2]]
            sent = [t + offset for t in lane["acks"][1::3]]
            answered = [t + offset for t in lane["acks"][2::3]]
            server = lanes.get(lane["name"], {"conns": [], "generated": 0})
            result = {
                "connections": len(lane["conns"]),
                "ends": [{"after_s": round((c["ended"] - (c.get("opened") or c["tried"])) / 1000, 1),
                          "why": c["why"], "code": c.get("code"), "opened": "opened" in c,
                          "at": c["ended"] + offset} for c in lane["conns"] if "ended" in c],
                "received": len(numbers),
                "sent_unanswered": len(lane["unanswered"]) // 2,
                "answered": len(sent),
            }
            if numbers:
                have = set(numbers)
                gone = [n for n in range(numbers[0], numbers[-1] + 1) if n not in have]
                on_wire = [n for n in gone
                           if any(c["first"] and c["first"] <= n <= c["last"] for c in server["conns"])]
                gaps = [(b - a, a) for a, b in zip(arrivals, arrivals[1:])]
                result.update({
                    "duplicates": len(numbers) - len(have),
                    "missing_sent_but_lost": len(on_wire), "missing_nobody_connected": len(gone) - len(on_wire),
                    "longest_gap_ms": max(gaps, default=(0, 0))[0],
                    "silent_at_end_s": round((report["at"] + offset - arrivals[-1]) / 1000, 1),
                })
            if sent:
                trips = sorted(b - a for a, b in zip(sent, answered))
                result["round_trip_ms"] = {"median": statistics.median(trips),
                                           "p99": trips[int(len(trips) * 0.99)], "max": trips[-1]}
            result["after"] = {}
            for name, at in moments:
                first = next((t for t in arrivals if t >= at), None)
                # A message sent after the moment and answered: the connection works both ways again.
                fresh = min((b for a, b in zip(sent, answered) if a >= at), default=None)
                result["after"][name] = {"first_message_ms": first and first - at, "round_trip_ms": fresh and fresh - at}
            shown[lane["name"]] = result
        return {"lanes": shown, "agent": report["agent"], "boots": report["boots"], "clock": report["clock"],
                "events": [[e["name"], e["at"] + offset - self.started, e.get("detail")] for e in report["events"]]}

    def event_after(self, name, at):
        """The page's own event at or after a moment, on the server's clock."""
        for report in reversed(self.pages()):
            offset = report["clock"].get("offset") or 0
            for event in report["events"]:
                if event["name"] == name and event["at"] + offset >= at - 500:
                    return event["at"] + offset
        return None

    def save(self, moments=(), **more):
        result = {"run": self.run, "case": self.case, "attempt": self.number, "phone": self.phone.version,
                  "platform": self.phone.name, **more}
        try:
            result.update(self.measure(moments))
            result["standstill_s"] = self.phone.standstill()
        except Exception as error:  # A broken measurement must not hide the runs after it.
            result["measure_error"] = repr(error)
        (self.out / "logs").mkdir(exist_ok=True)
        (self.out / "logs" / f"{self.run}.log").write_text(self.phone.log())
        if self.phone.name == "ios" and (self.phone.documents / "helper.log").exists():
            text = (self.phone.documents / "helper.log").read_text(errors="replace")
            (self.out / "logs" / f"{self.run}.helper.log").write_text(text)
        self.results.append(result)
        with open(self.out / "results.jsonl", "a") as file:
            file.write(json.dumps(result) + "\n")
        brief = {name: {k: v for k, v in lane.items() if k != "ends"} | {"ends": [e["why"] for e in lane["ends"]]}
                 for name, lane in result.get("lanes", {}).items()}
        say(json.dumps({**{k: v for k, v in result.items() if k not in ("lanes", "events", "agent", "clock")},
                        "lanes": brief}))

    # -- cases ------------------------------------------------------------------------------------

    def foreground(self, number, minutes=10.0, **_):
        """1: a connection in the foreground, messages both ways."""
        self.begin(f"foreground{minutes:g}", number)
        if not self.connected():
            return
        time.sleep(30)
        path_early = self.helper("status")
        time.sleep(max(0.0, minutes * 60 - 30))
        self.fresh_report()
        self.save(path=self.helper("status"), path_early=path_early)

    def background(self, number, minutes=1.0, reopen=False, tell=False, glance=False, **_):
        """2: away for some minutes and back; with `glance`, looked at once more half a minute after
        leaving, so the last word both sides heard is from the middle of falling asleep."""
        options = {name: True for name, wanted in (("reopen", reopen), ("tell", tell)) if wanted}
        self.begin("-".join([f"background{minutes:g}".replace(".", "_"), *options] + ["glance"] * bool(glance)), number, **options)
        if not self.connected():
            return
        time.sleep(15)
        left = mark(self.run, "leave")
        self.phone.background()
        if glance:
            time.sleep(35)
            self.phone.foreground()
            time.sleep(5)
            self.phone.background()
        time.sleep(minutes * 60)
        evidence = self.phone.evidence()
        returned = mark(self.run, "return")
        self.phone.foreground()
        self.settle(returned, evidence=evidence, left=left)

    def settle(self, returned, wait=60, **more):
        """After a return: waits for the Chat's lane, lets it run on, and measures from the moment
        the page was visible again."""
        # The page's own word counts: after a sleep the server may first get what was still under way
        # on a connection the page has already given up.
        if not until(lambda: self.heard(returned + 1500, "chat"), 20):
            self.stacks("late")
            if not until(lambda: self.heard(returned + 1500, "chat"), wait - 20):
                more["repair"] = self.repair(returned)
        # The connection nobody recovers may still come back when TCP sends again, so it gets time.
        until(lambda: self.alive(returned + 1500, "plain"), 150, 1)
        heard_by_server = self.alive(returned + 1500, "plain")
        until(lambda: self.heard(returned + 1500, "plain") or self.ended("plain"), 150, 2)
        time.sleep(6)
        self.fresh_report()
        visible = self.event_after("visible", returned)
        moments = [("command", returned)] + ([("visible", visible)] if visible else [])
        self.save(moments, server_heard_plain_ms=heard_by_server and heard_by_server - returned, **more)

    def stacks(self, name):
        """What both nodes' goroutines wait for."""
        files = {"phone": self.helper("stacks").get("stacks", "")}
        with urllib.request.urlopen(f"{API}/stacks", timeout=10) as answer:
            files["server"] = answer.read().decode()
        (self.out / "logs").mkdir(exist_ok=True)
        for side, text in files.items():
            (self.out / "logs" / f"{self.run}.{name}.{side}.stacks.txt").write_text(text)

    def repair(self, returned):
        """The Chat's lane did not come back by itself: what works, and which step brings it back?
        The steps go from the node to the page and end with a new start of the app."""
        say("the page did not come back")
        self.stacks("stuck")
        self.phone.command("look")
        found = {"status": self.helper("status"), "probe": self.helper(f"probe {HOST.split('//')[1]}:443")}
        time.sleep(5)
        found["page"] = re.findall(r"page says: (.*)", self.phone.log())[-1:]
        self.phone.picture(self.out / f"{self.run}.png")
        found["steps"] = []
        for step in ("wake", "helper network-changed", "helper rebind", "restart", "reload"):
            at = mark(self.run, step.replace(" ", "-"))
            if step == "restart":
                self.phone.start(f"{HOST}/connection?run={self.run}", {}, fresh=False)
            else:
                self.phone.command(*step.split(" ", 1))
            time.sleep(10)
            probe = self.helper(f"probe {HOST.split('//')[1]}:443")
            back = until(lambda: self.alive(at), 25)
            found["steps"].append({"step": step, "probe": probe, "recovered_ms": back and back - at})
            if back:
                break
        say(json.dumps(found))
        return found

    def network(self, number, tell=False, **_):
        """3: Wi-Fi, mobile data, Wi-Fi again, with the page in the foreground."""
        self.phone.adb("svc", "data", "enable")
        self.phone.adb("svc", "wifi", "enable")
        until(lambda: "WIFI" in self.default_network(), 60, 1)
        self.begin(f"network{'-told' if tell else ''}", number, tellNetwork=bool(tell))
        if not self.connected():
            return
        time.sleep(20)
        moments, seen = [], [self.default_network()]
        paths = [self.helper("status").get("peers")]
        for name, state in (("mobile", "disable"), ("wifi", "enable")):
            moments.append((name, mark(self.run, name)))
            self.phone.adb("svc", "wifi", state)
            time.sleep(60)
            seen.append(self.default_network())
            paths.append(self.helper("status").get("peers"))
        self.fresh_report()
        self.save(moments, networks=seen, paths=paths)

    def outage(self, number, tell=False, seconds=30.0, **_):
        """3b: no network at all for a while, with the page in the foreground."""
        self.begin(f"outage{seconds:g}{'-told' if tell else ''}", number, tellNetwork=bool(tell))
        if not self.connected():
            return
        time.sleep(20)
        lost = mark(self.run, "lost")
        self.phone.adb("cmd", "connectivity", "airplane-mode", "enable")
        time.sleep(seconds)
        back = mark(self.run, "back")
        self.phone.adb("cmd", "connectivity", "airplane-mode", "disable")
        time.sleep(75)
        self.fresh_report()
        self.save([("lost", lost), ("back", back)], networks=[self.default_network()])

    def default_network(self):
        text = self.phone.adb("dumpsys", "connectivity")
        active = re.search(r"Active default network: (\S+)", text)
        if not active:
            return "none"
        kind = re.search(rf"NetworkAgentInfo\{{network\{{{active.group(1)}\}}.*?(?:ni\{{|Transports: )(\w+)", text)
        return kind.group(1).upper() if kind else active.group(1)

    def idle(self, number, minutes=5.0, **_):
        """4a: the screen off and the phone forced into Doze."""
        adb = self.phone.adb
        self.begin(f"idle{minutes:g}", number)
        if not self.connected():
            return
        time.sleep(15)
        adb("dumpsys", "battery", "unplug")
        adb("dumpsys", "deviceidle", "enable")
        slept = mark(self.run, "sleep")
        adb("input", "keyevent", "KEYCODE_SLEEP")
        time.sleep(3)
        forced = adb("dumpsys", "deviceidle", "force-idle")
        time.sleep(minutes * 60)
        evidence = self.phone.evidence() | {"forced": forced, "deep": adb("dumpsys", "deviceidle", "get", "deep")}
        adb("dumpsys", "deviceidle", "unforce")
        adb("dumpsys", "battery", "reset")
        returned = mark(self.run, "return")
        adb("input", "keyevent", "KEYCODE_WAKEUP")
        adb("wm", "dismiss-keyguard")
        self.phone.foreground()
        self.settle(returned, evidence=evidence, left=slept)

    def freeze(self, number, minutes=1.0, **_):
        """4b: the app's process frozen in the background, as the system freezes cached apps."""
        self.begin(f"freeze{minutes:g}", number)
        if not self.connected():
            return
        time.sleep(15)
        left = mark(self.run, "leave")
        self.phone.background()
        time.sleep(2)
        answer = self.phone.adb("am", "freeze", self.phone.package)
        time.sleep(minutes * 60)
        evidence = self.phone.evidence() | {"freeze": answer}
        returned = mark(self.run, "return")
        self.phone.foreground()
        self.settle(returned, evidence=evidence, left=left)

    def proxy_same(self, number, down=5.0, **_):
        """5a: the proxy ends with its tunnels and opens again on its port with its password."""
        self.begin(f"proxy-same-port{down:g}", number)
        if not self.connected():
            return
        time.sleep(10)
        ended = mark(self.run, "down")
        stop = self.helper("proxy-stop")
        time.sleep(down)
        start = self.helper("proxy-start same")
        up = mark(self.run, "up")
        until(lambda: self.alive(up), 90)
        time.sleep(8)
        self.fresh_report()
        self.save([("down", ended), ("up", up)], stop=stop, start=start)

    def proxy_other(self, number, direct=False, store="", quiet=False, wake=False, **_):
        """5b: the proxy comes back on another port. First nobody does anything, then the app takes
        one step after another until the Chat's lane works; `direct` sets the new port at once.
        With `quiet` the page makes no other request while its socket is away, so the socket itself
        has to get past the proxy's password. With `wake` the app sets the port and wakes the page."""
        options = {"store": store} if store else {}
        name = f"proxy-other-port{'-direct' if direct else ''}{'-' + store if store else ''}{'-quiet' if quiet else ''}{'-wake' if wake else ''}"
        self.begin(name, number, query="&quiet=1" if quiet else "", **options)
        if not self.connected():
            return
        time.sleep(10)
        ended = mark(self.run, "down")
        stop = self.helper("proxy-stop")
        time.sleep(3)
        start = self.helper("proxy-start 0")
        moments, steps = [("down", ended)], []
        ladder = [("set-proxy", str(start.get("port")), 45), ("prime", None, 100 if quiet else 45), ("reload", None, 25),
                  ("recreate", None, 25)]
        if wake:
            ladder = [("set-proxy", str(start.get("port")), 0), ("wake", None, 45), ("reload", None, 25)]
        if self.phone.name == "ios":
            ladder.append(("recreate-in-new-store", None, 25))
        if not direct and not wake:
            ladder.insert(0, (None, None, 25))
        for step, value, wait in ladder:
            at = mark(self.run, step or "nothing")
            moments.append((step or "nothing", at))
            if step:
                self.phone.command(step, value)
            worked = until(lambda: self.alive(at), wait)
            steps.append({"step": step or "nothing", "recovered_ms": worked and worked - at})
            say(f"{step or 'nothing'}: {'works' if worked else 'still broken'}")
            if worked:
                break
        time.sleep(8)
        self.fresh_report()
        session = [r["session"] for r in api(f"/state?run={self.run}")["run"]["requests"]]
        self.save(moments, stop=stop, start=start, steps=steps, session_seen=session)

    def helper_killed(self, number, **_):
        """5c: the helper's process ends and the app starts another: new port, new password."""
        self.begin("helper-killed", number)
        if not self.connected():
            return
        time.sleep(10)
        killed = mark(self.run, "killed")
        self.phone.command("kill-helper")
        until(lambda: "helper ended" in self.phone.log(), 10)
        restarted = mark(self.run, "restarted")
        self.phone.command("start-helper")
        worked = until(lambda: self.alive(restarted), 90)
        steps = [{"step": "start-helper", "recovered_ms": worked and worked - restarted}]
        for step in ("prime", "reload"):
            if worked:
                break
            at = mark(self.run, step)
            self.phone.command(step)
            worked = until(lambda: self.alive(at), 45)
            steps.append({"step": step, "recovered_ms": worked and worked - at})
        time.sleep(8)
        self.fresh_report()
        self.save([("killed", killed), ("restarted", restarted)], steps=steps)

    def restart(self, number, **_):
        """6: the app is ended and started again; the node needs no new sign-in."""
        self.phone.stop()
        time.sleep(2)
        before = api("/state?run=x")["signIns"]
        self.begin("restart", number)
        first = until(lambda: self.alive(self.started), 120, 0.05)
        self.fresh_report()
        self.save(first_message_ms=first and first - self.started, sign_ins_before=before,
                  sign_ins_after=api("/state?run=x")["signIns"],
                  node=re.findall(r"node .*|state key .*|new state key.*", self.phone.log()))

    def files(self, number, job="upload", handlers=True, **_):
        """7: 50 MB through the page, with and without what the app has to add."""
        self.begin(f"file-{job}{'' if handlers else '-without-app'}", number, path="/files", query=f"&do={job}",
                   fileHandlers=bool(handlers))

        def reports():
            return api(f"/state?run={self.run}")["run"]["files"]

        if not until(lambda: any(r["step"] == "ready" for r in reports()), 120):
            return self.save(note="the page did not load")
        time.sleep(2)
        tapped = mark(self.run, "tap")
        self.phone.tap()

        def done():
            log = self.phone.log()
            if job == "upload":
                return any(r["step"] in ("done", "failed") for r in reports())
            return re.search(r"download .*(done:|failed)", log)

        finished = until(done, 180 if handlers else 20, 0.5)
        took = now() - tapped
        if job == "link" and handlers and self.phone.name == "android":
            time.sleep(16)
        state = api(f"/state?run={self.run}")
        self.save(finished=bool(finished), took_ms=took, page=reports(), expected_sha256=state["fileSha256"],
                  requests=state["run"]["requests"],
                  app=[line.split(": ", 1)[-1] if self.phone.name == "android" else line.split(" ", 1)[-1]
                       for line in self.phone.log().splitlines()
                       if re.search(r"download|upload|file chooser|file picker|DownloadManager|http ", line, re.I)])


def measured(results):
    """Whether every case was measured. A connection that did not come back is a measurement too."""
    return bool(results) and not any(r.get("note") or r.get("measure_error") for r in results)


def options_of(word):
    name, _, rest = word.partition(":")
    options = {}
    for pair in filter(None, rest.split(",")):
        key, _, value = pair.partition("=")
        options[key] = float(value) if re.fullmatch(r"[\d.]+", value) else value
    return name, int(options.pop("rounds", 1)), options


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--platform", choices=("android", "ios"), required=True)
    parser.add_argument("--udid")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--name", required=True, help="begins the name of each run")
    parser.add_argument("cases", nargs="+")
    arguments = parser.parse_args()
    phone = Android(None) if arguments.platform == "android" else Ios(arguments.udid)
    say(phone.version)
    trial = Trial(phone, arguments.out, arguments.name)
    broken = False
    for word in arguments.cases:
        name, rounds, options = options_of(word)
        for number in range(1, rounds + 1):
            try:
                getattr(trial, name.replace("-", "_"))(number, **options)
            except Exception as error:
                broken = True
                say(f"{word} round {number} broke: {error!r}")
            if len(trial.results) == 1 and trial.results[0].get("note"):
                say("the first page never came up; the rest would only wait in vain")
                sys.exit(1)
    # Only a trial that could not measure is an error; what it measured is for people to judge.
    if broken or not measured(trial.results):
        sys.exit(1)


if __name__ == "__main__":
    main()
