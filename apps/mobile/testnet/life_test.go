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

// answers checks that the page works again on its own: it is the same page, and it hears the
// Environment.
func answers(t *testing.T, page *Page) {
	t.Helper()
	began := time.Now()
	eventually(t, 40*time.Second, "the same page hears the Environment again", func() bool {
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		again, err := network.Sites.Page(ctx, page.Address)
		if err != nil || again.ID != page.ID {
			return false
		}
		_, err = network.Sites.Run(ctx, again, "return (await fetch('/again')).status")
		return err == nil
	})
	t.Logf("the page works again after %.1f s", time.Since(began).Seconds())
}

// measured reads the trial's screen until the section's last line tells of first data.
func measured(t *testing.T, section string) string {
	t.Helper()
	var line string
	eventually(t, 40*time.Second, "a first answer under "+section, func() bool {
		line = lastLine(result(t), section)
		return strings.Contains(line, "první data za")
	})
	t.Logf("%s: %s", section, line)
	return line
}

func lastLine(report, section string) string {
	_, rest, found := strings.Cut(report, "\n"+section+"\n")
	if !found {
		return ""
	}
	lines, _, _ := strings.Cut(rest, "\n\n")
	all := strings.Split(lines, "\n")
	return all[len(all)-1]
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
	pageOf(t, "https://"+overviewHost+"/")
	find(t, "Overview")
	inChat(t)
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
	find(t, "Bob · Chat")
	measured(t, "Spuštění App")
	stillSignedIn(t)
}

func TestStartAfterForceStop(t *testing.T) {
	inChat(t)
	shell(t, "am force-stop "+appID)
	front(t)
	pageOf(t, "https://"+overviewHost+"/")
	find(t, "Overview")
	inChat(t)
	stillSignedIn(t)
}

func stillSignedIn(t *testing.T) {
	t.Helper()
	if got := network.SignIns.Load(); got != 1 {
		t.Errorf("%d sign-ins of the node, want the first one only", got)
	}
}

func TestAnEnvironmentThatDoesNotAnswer(t *testing.T) {
	page := inChat(t)
	leave(t, page, "location.href = 'https://"+downHost+"/'")
	find(t, "The Environment does not answer yet")
	tap(t, "Back to the Overview")
	pageOf(t, "https://"+overviewHost+"/")
	find(t, "Overview")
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

// The Organization takes the phone's access away: the last byte's time stays in the record, the app
// asks for a new sign-in by itself, and after it the same app works again.
func TestAccessTakenAwayAndGivenBack(t *testing.T) {
	inChat(t)
	before := network.SignIns.Load()
	network.ExpirePhone()
	find(t, "Sign in to your Organization")
	phone.Picture(t.Context(), "sign-in")
	report := result(t)
	if !regexp.MustCompile(`Poslední přijatý bajt z Prostředí: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}`).MatchString(report) {
		t.Errorf("no time of the last byte: %s", report)
	}
	if !strings.Contains(lastLine(report, "Uzel v síti"), "čeká na přihlášení") {
		t.Errorf("the node's state is not in the record: %s", report)
	}
	tap(t, "Sign in with the browser")
	eventually(t, time.Minute, "the new sign-in's page in the browser", func() bool {
		return network.SignIns.Load() == before+1
	})
	inChat(t)
}
