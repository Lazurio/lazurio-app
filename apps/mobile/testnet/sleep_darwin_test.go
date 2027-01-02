package testnet

import (
	"errors"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// away leaves the app for the time and comes back to the same process.
func away(t *testing.T, limit time.Duration, meanwhile func(pid int)) {
	t.Helper()
	pid := front(t)
	do(t, "home", "")
	began := time.Now()
	if meanwhile != nil {
		meanwhile(pid)
	}
	time.Sleep(limit - time.Since(began))
	if now := front(t); now != pid {
		t.Fatalf("the app was started anew: %d, then %d", pid, now)
	}
}

// The long sleep with a glance at the app half a minute after leaving is the case in which the
// connection did not come back while the library held 64 packets (proofs/phone-connection).
func TestReturnAfterASleep(t *testing.T) {
	saved := 0
	for round := range *sleeps {
		page := inChat(t)
		time.Sleep(10 * time.Second)
		if *sleepFor > 5*time.Minute {
			away(t, 35*time.Second, nil)
			time.Sleep(5 * time.Second)
		}
		away(t, *sleepFor, nil)
		answers(t, page)
		line := measured(t, "Návraty do App")
		t.Logf("round %d: %s", round+1, line)
		if *stuck && strings.Contains(line, "POJISTKA") {
			saved++
		} else if !strings.Contains(line, "vlastní pokus App: spojení za") {
			t.Errorf("the app's own attempt is missing or the safety net was needed: %s", line)
		}
		// Otherwise the simulator did not put the app to sleep and the round proves nothing.
		stood := regexp.MustCompile(`App stála (?:(\d+) min )?(\d+) s`).FindStringSubmatch(line)
		if stood == nil {
			t.Fatalf("no standstill in %s", line)
		}
		minutes, _ := strconv.Atoi(stood[1])
		seconds, _ := strconv.Atoi(stood[2])
		if slept := time.Duration(minutes*60+seconds) * time.Second; slept < *sleepFor-40*time.Second {
			t.Errorf("the app stood still only for %s of %s", slept, *sleepFor)
		}
	}
	if *stuck {
		t.Logf("a new node brought the page back after %d of %d sleeps", saved, *sleeps)
	}
}

// A person reads something in the browser and comes back, again and again. The app stands still in
// between, and its node has to live through every wake.
func TestReturnFromAnotherApp(t *testing.T) {
	page := inChat(t)
	for round := range *returns {
		away(t, time.Duration(14+round%3*6)*time.Second, func(int) {
			simctl(t, "openurl", "https://"+foreignHost+"/read")
		})
		answers(t, page)
		time.Sleep(4 * time.Second) // What the wake began in the node ends only now.
	}
}

// iOS takes the proxy's socket from an app that sleeps. The proxy comes back on the same port, so
// the page works on without a new load.
func TestReturnWithoutTheProxysSocket(t *testing.T) {
	page := inChat(t)
	pid := front(t)
	before := loseProxy(t, pid)
	away(t, 15*time.Second, func(pid int) { proxyLost(t, pid) })
	answers(t, page)
	after, err := proxyPort(t.Context(), pid)
	if err != nil {
		t.Fatal(err)
	}
	if before != after {
		t.Errorf("the proxy moved from port %d to %d", before, after)
	}
	measured(t, "Návraty do App")
}

// loseProxy has the app put another socket in the place of its listener once it leaves the front
// (ios/Trial/LostSocket.swift), and gives the port it had.
func loseProxy(t *testing.T, pid int) int {
	t.Helper()
	port, err := proxyPort(t.Context(), pid)
	if err != nil {
		t.Fatal(err)
	}
	simctl(t, "spawn", "notifyutil", "-p", "io.lazurio.app.trial.lose-socket")
	return port
}

func proxyLost(t *testing.T, pid int) {
	t.Helper()
	eventually(t, 10*time.Second, "nobody listens on the proxy's port", func() bool {
		_, err := proxyPort(t.Context(), pid)
		return errors.Is(err, errNoListener)
	})
}

// Another app has the port by the time of the return. The proxy opens elsewhere with another
// password, and the page finds its way there.
func TestReturnWhenAnotherAppHasTheProxysPort(t *testing.T) {
	page := inChat(t)
	port := loseProxy(t, front(t))
	var mu sync.Mutex
	passwords := map[string]bool{}
	away(t, 20*time.Second, func(pid int) {
		proxyLost(t, pid)
		listener, err := net.Listen("tcp", net.JoinHostPort(bindAddress, strconv.Itoa(port)))
		if err != nil {
			t.Fatal(err)
		}
		server := &http.Server{ReadHeaderTimeout: 5 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			passwords[r.Header.Get("Proxy-Authorization")] = true
			mu.Unlock()
			w.WriteHeader(http.StatusBadGateway)
		})}
		t.Cleanup(func() { _ = server.Close() })
		go func() { _ = server.Serve(listener) }()
	})
	answers(t, page)
	after, err := proxyPort(t.Context(), front(t))
	if err != nil {
		t.Fatal(err)
	}
	if after == port {
		t.Errorf("the proxy is still on port %d", port)
	}
	mu.Lock()
	heard := passwords
	passwords = map[string]bool{}
	mu.Unlock()
	t.Logf("the other app heard %d passwords", len(heard))
	// What it heard opens nothing any more.
	for password := range heard {
		request, err := http.NewRequestWithContext(t.Context(), http.MethodConnect, "http://127.0.0.1:"+strconv.Itoa(after), nil)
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
			t.Errorf("the old password still opens the proxy: %s", response.Status)
		}
	}
}

// The connection does not come back within the app's own attempt: the app starts the node again
// behind the same proxy, the page stays, and the result shows it.
func TestSafetyNet(t *testing.T) {
	page := inChat(t)
	away(t, 15*time.Second, func(int) { network.StopEnvironment() })
	time.Sleep(14 * time.Second)
	if err := network.StartEnvironment(); err != nil {
		t.Fatal(err)
	}
	answers(t, page)
	eventually(t, 40*time.Second, "the safety net in the result", func() bool {
		line := lastLine(result(t), "Návraty do App")
		t.Log(line)
		return strings.Contains(line, "POJISTKA: uzel spuštěn znovu za 10,") && strings.Contains(line, ", spojení za ")
	})
	stillSignedIn(t)
}

// The system ends the process in the background; the person comes back to the same page and to a
// node that is still signed in.
func TestReturnAfterTheSystemEndedTheApp(t *testing.T) {
	inChat(t)
	pid := front(t)
	do(t, "home", "")
	time.Sleep(8 * time.Second)
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Second)
	seen := len(network.Sites.Seen(byApp(chatHost)))
	if now := front(t); now == pid {
		t.Fatal("the process is the same")
	}
	eventually(t, 40*time.Second, "the same page again", func() bool {
		return len(network.Sites.Seen(byApp(chatHost))) > seen
	})
	find(t, pageShown)
	measured(t, "Spuštění App")
	stillSignedIn(t)
}

// The person throws the app out of the switcher and opens it again.
func TestStartAfterThePersonEndedTheApp(t *testing.T) {
	inChat(t)
	do(t, "quit", "")
	startsAt(t, chatHost)
	stillSignedIn(t)
}

// The account loses the network while the person is at the service. Only an iPhone hears of it there: its
// window is a part of the app, while Android's browser stands before it and the app reads nothing until
// the person is back. What the library does then is in its own tests.
func TestNetworksIntegrationEndsWithItsNetwork(t *testing.T) {
	_, second := withBoth(t)
	service(t, "stays", 0)
	page := shows(t, "https://launchpad."+second.in.bob+"/integrations/app/clickup")
	session := connects(t, page)
	before := lists()
	hasNetworks(mine, domain)
	// A minute after the Overview, or nine more when the way here took longer.
	eventually(t, 11*time.Minute, "the app asks for the networks", func() bool { return lists() > before })
	cameBy(t, second.in, goes(t, session, time.Minute, "start", "cancel"))
	// The page's network is gone, and with it the test's way into the page. The person gets on.
	endApp(t)
	front(t)
	find(t, "The page can’t be opened")
	tap(t, "Back to the Overview")
	showsTheOverview(t)
	shows(t, chat)
}
