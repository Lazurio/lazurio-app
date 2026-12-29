//go:build !darwin

package testnet

import (
	"context"
	"net/http"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// What the app and its library do for the page after a return (README.md, "The safety net of a
// return").

// ownAttempt waits until the last return tells that the library's own attempt got through, without
// a new start of the node.
func ownAttempt(t *testing.T) {
	t.Helper()
	line := ""
	eventually(t, 40*time.Second, "the app's own attempt in the result", func() bool {
		line = lastLine(result(t), "Návraty do App")
		return strings.Contains(line, ", spojení za ") || strings.Contains(line, "vlastní pokus App: spojení za ")
	})
	t.Log(line)
	if strings.Contains(line, "POJISTKA") {
		t.Errorf("the node started anew: %s", line)
	}
}

// away leaves the app for the time and comes back to the same process.
func away(t *testing.T, limit time.Duration, meanwhile func()) {
	t.Helper()
	process := appProcess(t)
	shell(t, "input keyevent HOME")
	began := time.Now()
	if meanwhile != nil {
		meanwhile()
	}
	time.Sleep(limit - time.Since(began))
	front(t)
	if now := appProcess(t); now != process {
		t.Fatalf("the app was started anew: %s, then %s", process, now)
	}
}

func appProcess(t *testing.T) string {
	t.Helper()
	return strings.TrimSpace(shell(t, "pidof "+appID))
}

var listens = regexp.MustCompile(`127\.0\.0\.1:(\d+) `)

// proxyPort is the port the app listens on, or "" when it listens nowhere. Only the system knows it.
func proxyPort(t *testing.T) string {
	t.Helper()
	process := appProcess(t)
	for _, line := range strings.Split(shell(t, "su 0 ss -ltnp"), "\n") {
		if port := listens.FindStringSubmatch(line); port != nil && strings.Contains(line, "pid="+process+",") {
			return port[1]
		}
	}
	return ""
}

// loseProxy takes the proxy's socket away from the app, as a system may do to one that sleeps, and
// gives the port it had.
func loseProxy(t *testing.T) string {
	t.Helper()
	port := proxyPort(t)
	if port == "" {
		t.Fatalf("the app listens nowhere:\n%s", shell(t, "su 0 ss -ltnp"))
	}
	shell(t, "su 0 ss -ltnK 'sport = :"+port+"'")
	eventually(t, 10*time.Second, "nobody listens on the proxy's port", func() bool { return proxyPort(t) == "" })
	return port
}

// environmentStops makes the Environment refuse every new connection until environmentStarts, or
// until the test ends.
func environmentStops(t *testing.T) {
	t.Helper()
	network.StopEnvironment()
	stopped = true
	t.Cleanup(func() {
		if stopped {
			environmentStarts(t)
		}
	})
}

var stopped bool

func environmentStarts(t *testing.T) {
	t.Helper()
	stopped = false
	if err := network.StartEnvironment(); err != nil {
		t.Fatal(err)
	}
}

// The library says after each return that the way is open, and the app then wakes the page by the
// events of a browser. The network did not change, so nobody else says "online".
func TestReturnWakesThePage(t *testing.T) {
	page := inChat(t)
	runIn(t, page, `window.woken = []; for (const [on, name] of [[window, 'online'], [document, 'visibilitychange']])
		on.addEventListener(name, (event) => { if (!event.isTrusted) woken.push(name) });`)
	away(t, 5*time.Second, nil)
	eventually(t, 20*time.Second, "the page is woken", func() bool {
		return runIn(t, page, "return woken.join()") == "online,visibilitychange"
	})
}

// The proxy comes back on the same port, so the page works on without a new load.
func TestReturnWithoutTheProxysSocket(t *testing.T) {
	page := inChat(t)
	before := ""
	away(t, 10*time.Second, func() { before = loseProxy(t) })
	answers(t, page)
	if after := proxyPort(t); before != after {
		t.Errorf("the proxy moved from port %s to %s", before, after)
	}
	measured(t, "Návraty do App")
}

// Another app has the port by the time of the return. The proxy opens elsewhere with another
// password, and the page finds its way there. The page holds nothing but a WebSocket, for which the
// web view never asks the app for the new password.
func TestReturnWhenAnotherAppHasTheProxysPort(t *testing.T) {
	page := inChat(t)
	port := ""
	var heard func() []map[string]string
	away(t, 20*time.Second, func() {
		port = loseProxy(t)
		heard = loopback(t, "-taken", port)
	})
	answers(t, page)
	after := proxyPort(t)
	if after == port || after == "" {
		t.Fatalf("the proxy was on port %s and is on %q", port, after)
	}
	passwords := map[string]bool{}
	for _, request := range heard() {
		if request["taken"] != "" {
			passwords[request["password"]] = true
		}
	}
	t.Logf("the other app heard %d passwords", len(passwords))
	// What it heard opens nothing any more.
	forwarded, err := phone.ADB(within(t, 10*time.Second), "forward", "tcp:0", "tcp:"+after)
	if err != nil {
		t.Fatal(err)
	}
	here := strings.TrimSpace(forwarded)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = phone.ADB(ctx, "forward", "--remove", "tcp:"+here)
	})
	passwords[""] = true
	for password := range passwords {
		request, err := http.NewRequestWithContext(within(t, 20*time.Second), http.MethodConnect, "http://127.0.0.1:"+here, nil)
		if err != nil {
			t.Fatal(err)
		}
		request.Host = chatHost + ":443"
		request.Header.Set("Proxy-Authorization", password)
		response, err := http.DefaultTransport.RoundTrip(request)
		if err != nil {
			t.Fatal(err)
		}
		_ = response.Body.Close()
		if response.StatusCode != http.StatusProxyAuthRequired {
			t.Errorf("an old password still opens the proxy: %s", response.Status)
		}
	}
	stillSignedIn(t)
}

// The connection does not come back within the library's own attempt: it starts the node again behind
// the same proxy, the page stays, and the result shows it. It is the app's first run, the one with the
// sign-in, so this is also the test that a new start of the node covers no page then.
func TestSafetyNet(t *testing.T) {
	anew(t)
	page := inChat(t)
	process, port := appProcess(t), proxyPort(t)
	covers := screens(t)
	away(t, 12*time.Second, func() { environmentStops(t) })
	time.Sleep(14 * time.Second)
	environmentStarts(t)
	answers(t, page)
	eventually(t, 40*time.Second, "the safety net in the result", func() bool {
		line := lastLine(result(t), "Návraty do App")
		t.Log(line)
		return strings.Contains(line, "POJISTKA: uzel spuštěn znovu za 10,") && strings.Contains(line, ", spojení za ")
	})
	if now := proxyPort(t); now != port || appProcess(t) != process {
		t.Errorf("the proxy was on port %s of process %s and is on %s of %s", port, process, now, appProcess(t))
	}
	covered, seen := covers()
	t.Logf("the app's own screen covered the page %d times of %d", covered, seen)
	if covered > 0 || seen < 20 {
		t.Error("the page did not stay on the screen, or nobody looked")
	}
	stillSignedIn(t)
}

// The app is away again before the way opened. The time it is away says nothing about the
// connection, so the node does not start anew.
func TestLeavingEndsTheSearch(t *testing.T) {
	page := inChat(t)
	acted := func() string {
		return regexp.MustCompile(`Pojistka zasáhla: \d+×`).FindString(result(t))
	}
	before := acted()
	environmentStops(t)
	away(t, 4*time.Second, nil)
	time.Sleep(2 * time.Second)
	away(t, 20*time.Second, func() {
		time.Sleep(15 * time.Second)
		environmentStarts(t)
	})
	answers(t, page)
	ownAttempt(t)
	if after := acted(); before == "" || after != before {
		t.Errorf("%q, then %q", before, after)
	}
}

var ownScreen = regexp.MustCompile(`\{[0-9a-f]+ ([VIG])\S* .*app:id/screen\}`)

// screens looks again and again whether the app's own screen covers the page, and gives how many
// times it did and how many times it looked.
func screens(t *testing.T) func() (covered, seen int) {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	command := exec.CommandContext(ctx, "adb", "-s", phone.Serial, "shell",
		"while true; do dumpsys activity "+appID+" | grep app:id/screen}; done")
	var output strings.Builder
	command.Stdout = &output
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	end := sync.OnceFunc(func() { cancel(); _ = command.Wait() })
	t.Cleanup(end)
	return func() (covered, seen int) {
		end()
		for _, found := range ownScreen.FindAllStringSubmatch(output.String(), -1) {
			seen++
			if found[1] == "V" {
				covered++
			}
		}
		return covered, seen
	}
}

var versionCode = regexp.MustCompile(`versionCode=(\d+)`)

// A new build over an old one with the same key: the node is still signed in. It needs an earlier
// build, so it runs only when it gets one.
func TestUpdateKeepsTheSignIn(t *testing.T) {
	if *oldFile == "" {
		t.Skip("no earlier build: -old")
	}
	if network.SignIns.Load() > 0 {
		t.Fatal("run it alone: the earlier build has to sign in")
	}
	install := func(args ...string) int {
		if output, err := phone.ADB(within(t, 2*time.Minute), args...); err != nil {
			t.Fatal(output)
		}
		number, _ := strconv.Atoi(versionCode.FindStringSubmatch(shell(t, "dumpsys package "+appID))[1])
		return number
	}
	shell(t, "pm uninstall "+appID)
	before := install("install", *oldFile)
	signedIn(t)
	inChat(t)
	after := install("install", "-r", *appFile)
	t.Logf("from build %d to %d", before, after)
	if after <= before {
		t.Error("the new build is no newer")
	}
	front(t)
	pageOf(t, "https://"+overviewHost+"/")
	find(t, "Test page")
	inChat(t)
	stillSignedIn(t)
}
