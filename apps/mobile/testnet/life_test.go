//go:build !darwin

package testnet

import (
	"context"
	"regexp"
	"strings"
	"testing"
	"time"
)

func afterwards(t *testing.T, command string) {
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = phone.Shell(ctx, command)
	})
}

func TestReturnAfterTheSystemFrozeTheApp(t *testing.T) {
	page := inChat(t)
	shell(t, "input keyevent HOME")
	time.Sleep(12 * time.Second)
	t.Log(shell(t, "am freeze --sticky "+appID))
	afterwards(t, "am unfreeze --sticky "+appID)
	time.Sleep(20 * time.Second)
	shell(t, "am unfreeze --sticky "+appID)
	front(t)
	answers(t, page)
	ownAttempt(t)
	// The app is away from the moment its window is gone, and a busy emulator takes seconds to go home.
	if line := measured(t, "Návraty do App"); !regexp.MustCompile(`pryč (2[5-9]|3\d|4\d|5\d) s|pryč 1 min`).MatchString(line) {
		t.Errorf("the time away is wrong: %s", line)
	}
}

func TestReturnAfterDoze(t *testing.T) {
	page := inChat(t)
	afterwards(t, "dumpsys deviceidle unforce; dumpsys battery reset; input keyevent WAKEUP; wm dismiss-keyguard")
	shell(t, "dumpsys battery unplug; input keyevent SLEEP; dumpsys deviceidle enable")
	t.Log(shell(t, "dumpsys deviceidle force-idle"))
	time.Sleep(30 * time.Second)
	if state := strings.TrimSpace(shell(t, "dumpsys deviceidle get deep")); state != "IDLE" {
		t.Errorf("the phone is not in Doze: %s", state)
	}
	shell(t, "dumpsys deviceidle unforce; dumpsys battery reset; input keyevent WAKEUP; wm dismiss-keyguard")
	front(t)
	answers(t, page)
	measured(t, "Návraty do App")
	ownAttempt(t)
}

func TestOutage(t *testing.T) {
	page := inChat(t)
	afterwards(t, "cmd connectivity airplane-mode disable")
	shell(t, "cmd connectivity airplane-mode enable")
	find(t, "Offline")
	time.Sleep(10 * time.Second)
	shell(t, "cmd connectivity airplane-mode disable")
	answers(t, page)
	measured(t, "Změny sítě")
}

func TestStartWithoutANetwork(t *testing.T) {
	inChat(t)
	shell(t, "am force-stop "+appID)
	afterwards(t, "cmd connectivity airplane-mode disable")
	shell(t, "cmd connectivity airplane-mode enable")
	time.Sleep(3 * time.Second)
	front(t)
	find(t, "You are offline")
	shell(t, "cmd connectivity airplane-mode disable")
	pageOf(t, chat)
	find(t, pageShown)
}

func TestFromWifiToMobileAndBack(t *testing.T) {
	page := inChat(t)
	afterwards(t, "svc wifi enable; svc data enable")
	shell(t, "svc data enable; svc wifi disable")
	answers(t, page)
	if line := measured(t, "Změny sítě"); !strings.Contains(line, "mobilní data") {
		t.Errorf("not on mobile data: %s", line)
	}
	shell(t, "svc wifi enable")
	eventually(t, time.Minute, "the return to Wi-Fi in the record", func() bool {
		return strings.Contains(lastLine(result(t), "Změny sítě"), "Wi-Fi")
	})
	answers(t, page)
}

// The system ends the process in the background; the person comes back to the same page and to a
// node that is still signed in.
func TestReturnAfterTheSystemEndedTheApp(t *testing.T) {
	inChat(t)
	shell(t, "input keyevent HOME")
	time.Sleep(8 * time.Second)
	before := strings.TrimSpace(shell(t, "pidof "+appID))
	shell(t, "am kill "+appID)
	eventually(t, 20*time.Second, "the process is gone", func() bool {
		output, _ := phone.Shell(within(t, 5*time.Second), "pidof "+appID)
		return strings.TrimSpace(output) != before
	})
	seen := len(network.Sites.Seen(byApp(chatHost)))
	front(t)
	eventually(t, 40*time.Second, "the same page again", func() bool {
		return len(network.Sites.Seen(byApp(chatHost))) > seen
	})
	find(t, pageShown)
	measured(t, "Spuštění App")
	stillSignedIn(t)
}

func TestStartAfterForceStop(t *testing.T) {
	inChat(t)
	endApp(t)
	startsAt(t, chatHost)
	stillSignedIn(t)
}

// leftOn makes the page the one the app was left on.
func leftOn(t *testing.T, address string) {
	t.Helper()
	shell(t, "run-as "+appID+" sh -c 'printf %s "+address+" > no_backup/last-place'")
}

// Nothing the app writes where others read it names a host, an address or a link.
func TestNothingLeaksOut(t *testing.T) {
	inChat(t)
	report := result(t)
	t.Log(report)
	private := regexp.MustCompile(`(?i)lazurio\.io|lazurio\.ai|headscale|://|\b\d+\.\d+\.\d+\.\d+/\d|\b100\.\d+\.\d+\.\d+|fd7a:|` + regexp.QuoteMeta(*bind))
	if found := private.FindString(strings.ReplaceAll(report, webViewVersion(t), "")); found != "" {
		t.Errorf("the shared result holds %q", found)
	}
	pid := strings.TrimSpace(shell(t, "pidof "+appID))
	for _, line := range strings.Split(shell(t, "logcat -d --pid="+pid), "\n") {
		if private.MatchString(line) {
			t.Errorf("the system's log holds: %s", line)
		}
	}
}

func webViewVersion(t *testing.T) string {
	t.Helper()
	found := regexp.MustCompile(`Current WebView package.*, ([\d.]+)\)`).FindStringSubmatch(shell(t, "dumpsys webviewupdate"))
	if found == nil {
		t.Fatal("no version of the WebView")
	}
	t.Logf("WebView %s", found[1])
	return found[1]
}

func TestMemory(t *testing.T) {
	inChat(t)
	for _, line := range strings.Split(shell(t, "dumpsys meminfo "+appID), "\n") {
		if strings.Contains(line, "TOTAL PSS") || strings.Contains(line, "Native Heap:") {
			t.Log(strings.TrimSpace(line))
		}
	}
	for _, line := range strings.Split(shell(t, "dumpsys meminfo | grep -i 'webview.*sandboxed' | head -3"), "\n") {
		t.Log(strings.TrimSpace(line))
	}
}
