package testnet

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestOtherSchemesOpenNothing(t *testing.T) {
	page := inChat(t)
	for _, address := range []string{
		"app-settings:", "file:///etc/hosts", "tel:112", "sms:112", "mailto:someone@" + foreignHost,
		"itms-apps://apps.apple.com/app/id1", "shortcuts://",
		"https://user:password@" + chatHost + "/", "https://user@" + foreignHost + "/credentials",
	} {
		leave(t, page, "location.href = '"+address+"'")
		time.Sleep(300 * time.Millisecond)
	}
	time.Sleep(2 * time.Second)
	find(t, "Bob · Chat")
	runIn(t, page, "return 1")
	for _, seen := range network.Sites.Seen(func(r Request) bool { return r.Path == "/credentials" }) {
		t.Errorf("an address with credentials was opened: %+v", seen)
	}
}

// Another app on the phone asks for a password under the proxy's own name. The web view gives it
// none, by whatever name or address a page leads it there.
func TestNoOtherAppGetsTheProxyPassword(t *testing.T) {
	page := inChat(t)
	got := loopback(t)
	for _, host := range []string{
		"127.0.0.1", "localhost", "a.localhost", "[::1]", "0.0.0.0", "[::ffff:127.0.0.1]", loopbackHost,
	} {
		for _, base := range []string{"https://" + host + ":18443", "http://" + host + ":18080"} {
			ws := strings.Replace(base, "http", "ws", 1)
			runIn(t, page, `
				const ends = (promise) => Promise.race([promise.catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
				const frame = document.createElement('iframe'); frame.src = '`+base+`/frame'; document.body.append(frame);
				const image = new Image(); image.src = '`+base+`/image';
				try { new WebSocket('`+ws+`/socket') } catch {}
				await Promise.all([
					ends(fetch('`+base+`/server', {credentials: 'include'})),
					ends(fetch('`+base+`/proxy', {credentials: 'include'})),
					ends(fetch('`+base+`/opaque', {mode: 'no-cors', credentials: 'include'})),
				]);
				frame.remove();`)
		}
	}
	time.Sleep(2 * time.Second)
	reached := map[string]int{}
	for _, request := range got() {
		if request["password"] != "" {
			t.Errorf("a password was given away at %s%s", request["host"], request["target"])
		}
		reached[request["host"]]++
	}
	t.Logf("requests that reached the other app: %v", reached)
	// Otherwise the test would pass with nobody listening.
	if reached[loopbackHost+":18443"] == 0 {
		t.Error("the other app was not reached even by the name that leads to it")
	}
	runIn(t, page, "return (await fetch('/after')).status")
}

// loopback runs the other app, which for a simulator is any process of the Mac, and gives what it
// has seen so far.
func loopback(t *testing.T) func() []map[string]string {
	t.Helper()
	dir := t.TempDir()
	command(t, "go", "build", "-o", filepath.Join(dir, "loopback"), "./loopback")
	certificate, err := network.Leaf([]string{"localhost", "a.localhost", loopbackHost},
		[]net.IP{net.IPv4(127, 0, 0, 1), net.IPv6loopback, net.IPv4zero})
	if err != nil {
		t.Fatal(err)
	}
	key, err := x509.MarshalECPrivateKey(certificate.PrivateKey.(*ecdsa.PrivateKey))
	if err != nil {
		t.Fatal(err)
	}
	for name, block := range map[string]*pem.Block{
		"cert.pem": {Type: "CERTIFICATE", Bytes: certificate.Certificate[0]},
		"key.pem":  {Type: "EC PRIVATE KEY", Bytes: key},
	} {
		if err := os.WriteFile(filepath.Join(dir, name), pem.EncodeToMemory(block), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	other := exec.CommandContext(t.Context(), filepath.Join(dir, "loopback"),
		"-cert", filepath.Join(dir, "cert.pem"), "-key", filepath.Join(dir, "key.pem"))
	output, err := other.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := other.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = other.Process.Kill(); _ = other.Wait() })
	var mu sync.Mutex
	var seen []map[string]string
	go func() {
		for lines := bufio.NewScanner(output); lines.Scan(); {
			var request map[string]string
			if json.Unmarshal(lines.Bytes(), &request) == nil {
				mu.Lock()
				seen = append(seen, request)
				mu.Unlock()
			}
		}
	}()
	eventually(t, 20*time.Second, "the other app listens", func() bool {
		connection, err := net.DialTimeout("tcp", "127.0.0.1:18443", time.Second)
		if err != nil {
			return false
		}
		return connection.Close() == nil
	})
	return func() []map[string]string {
		mu.Lock()
		defer mu.Unlock()
		return append([]map[string]string(nil), seen...)
	}
}

// saved gives the SHA-256 of a file a person put into "On My iPhone", or nothing.
func saved(name string) string {
	home, _ := os.UserHomeDir()
	found, _ := filepath.Glob(filepath.Join(home, "Library/Developer/CoreSimulator/Devices", *udid,
		"data/Containers/Shared/AppGroup/*/File Provider Storage", name))
	for _, file := range found {
		if data, err := os.ReadFile(file); err == nil {
			sum := sha256.Sum256(data)
			return hex.EncodeToString(sum[:])
		}
	}
	return ""
}

// The app asks a failed page again every 15 seconds, but never while its answer is still on the way.
func TestASlowPageOpensAfterAll(t *testing.T) {
	page := inChat(t)
	network.Sites.Wait(chatHost+"/slow", -1)
	leave(t, page, "location.href = '/slow'")
	find(t, "The Environment does not answer yet")
	asked := func() int {
		return len(network.Sites.Seen(func(r Request) bool { return byApp(chatHost)(r) && r.Path == "/slow" }))
	}
	network.Sites.Wait(chatHost+"/slow", 17*time.Second)
	before := asked()
	pageOf(t, chat+"slow")
	if again := asked() - before; again != 1 {
		t.Errorf("the slow page was asked for %d times", again)
	}
}

// place is the button that puts the file where the person chose.
const place = "Move\nSave"

func TestFiles(t *testing.T) {
	TestWebSignIn(t) // The file is only for the page's own session.
	page := inChat(t)
	leave(t, page, "location.href = '/file.bin'")
	find(t, place)
	phone.Picture(t.Context(), "file-place")
	tap(t, place)
	eventually(t, 40*time.Second, "the whole file in the phone", func() bool {
		return saved("trial.bin") == network.Sites.FileSum()
	})
	find(t, "Bob · Chat")

	// A file the page made itself.
	page = inChat(t)
	tapped(t, page, `const a = document.createElement('a');
		a.href = URL.createObjectURL(new Blob(['made by the page'])); a.download = 'made.txt'; a.click();`)
	tap(t, place)
	eventually(t, 40*time.Second, "the page's own file in the phone", func() bool {
		return saved("made.txt") == sumOf([]byte("made by the page"))
	})

	page = inChat(t)
	tapped(t, page, `const i = Object.assign(document.createElement('input'), {type: 'file', multiple: true});
		i.hidden = true;
		document.body.append(i);
		i.onchange = async () => {
			const form = new FormData();
			for (const file of i.files) form.append('file', file);
			await fetch('/upload', {method: 'POST', body: form});
		};
		i.click();`)
	tap(t, "Choose File")
	time.Sleep(2 * time.Second)
	// The system offers what was saved lately, but not always; then a person looks for it.
	for _, step := range []string{"", "Browse", "On My iPhone"} {
		if step != "" {
			tap(t, step)
		}
		if _, err := phone.Find(within(t, 15*time.Second), "", "trial.bin"); err == nil {
			break
		}
	}
	tap(t, "trial.bin")
	tap(t, "Open\nDone")
	eventually(t, 40*time.Second, "the file at the Environment", func() bool {
		uploads := network.Sites.Uploads()
		return len(uploads) == 1 && uploads[0] == network.Sites.FileSum()
	})
	runIn(t, page, "return 1")
}

// Nothing the app writes where others read it names a host, an address or a link.
func TestNothingLeaksOut(t *testing.T) {
	inChat(t)
	pid := front(t)
	report := result(t)
	t.Log(report)
	private := regexp.MustCompile(`(?i)lazurio\.io|lazurio\.ai|headscale|://|\b100\.\d+\.\d+\.\d+|fd7a:`)
	if found := private.FindString(report); found != "" {
		t.Errorf("the shared result holds %q", found)
	}
	// Xcode's own part that watches the app under a test writes links of its makers.
	logs := simctl(t, "spawn", "log", "show", "--last", "10m", "--style", "compact",
		"--predicate", "processIdentifier == "+strconv.Itoa(pid)+` AND subsystem != "com.apple.dt.xctest"`)
	if strings.Count(logs, "\n") < 10 {
		t.Errorf("no log to look at: %s", logs)
	}
	for _, line := range strings.Split(logs, "\n") {
		// The system names the files of the app itself.
		if private.MatchString(strings.ReplaceAll(line, "file://", "")) && !strings.Contains(line, "Filtering the log data") {
			t.Errorf("the system's log holds: %s", line)
		}
	}
}

func TestMemory(t *testing.T) {
	inChat(t)
	output := command(t, "footprint", strconv.Itoa(front(t)))
	for _, line := range strings.Split(output, "\n") {
		if strings.Contains(line, "Footprint:") {
			t.Log(strings.TrimSpace(line))
		}
	}
}

func TestThePageSurvivesTheScreen(t *testing.T) {
	page := inChat(t)
	full := runIn(t, page, "return visualViewport.height")
	atEnd(t, func(ctx context.Context) {
		_, _ = phone.Do(ctx, order{Act: "turn", Text: "up"})
		_, _ = phone.Simctl(ctx, "ui", "appearance", "light")
	})
	do(t, "turn", "left")
	simctl(t, "ui", "appearance", "dark")
	eventually(t, 20*time.Second, "the page lies on its side", func() bool {
		return runIn(t, page, "return innerWidth > innerHeight && matchMedia('(prefers-color-scheme: dark)').matches") == "true"
	})
	find(t, "Bob · Chat")
	do(t, "turn", "up")
	eventually(t, 20*time.Second, "the page stands", func() bool {
		return runIn(t, page, "return visualViewport.height") == full
	})
	tapped(t, page, `const i = document.createElement('input'); i.style = 'font-size: 16px'; document.body.append(i); i.focus();`)
	eventually(t, 20*time.Second, "the keyboard takes its place from the page", func() bool {
		return runIn(t, page, "return visualViewport.height < "+full+" * 0.8") == "true"
	})
	find(t, "Bob · Chat")
	phone.Picture(t.Context(), "keyboard")
	// The same page all the time: nothing loaded it again.
	runIn(t, page, "document.activeElement.blur(); return 1")
}

func textWidth(t *testing.T, page *Page) float64 {
	t.Helper()
	width, err := strconv.ParseFloat(runIn(t, page, `const r = document.createRange();
		r.selectNodeContents(document.querySelector('button')); return r.getBoundingClientRect().width`), 64)
	if err != nil {
		t.Fatal(err)
	}
	return width
}

// Pictures of the app in Czech for a person's eyes: light and dark, large text and on its side.
func TestPicturesOfTheScreens(t *testing.T) {
	inChat(t)
	simctl(t, "terminate", appID)
	language = "cs"
	atEnd(t, func(ctx context.Context) {
		language = "en"
		for _, args := range [][]string{{"appearance", "light"}, {"content_size", "large"}} {
			_, _ = phone.Simctl(ctx, "ui", args...)
		}
		_, _ = phone.Do(ctx, order{Act: "turn", Text: "up"})
		_, _ = phone.Simctl(ctx, "terminate", appID)
	})
	var ordinary float64
	for _, look := range []struct {
		name    string
		on, off func()
	}{
		{"light", func() {}, func() {}},
		{"dark", func() { simctl(t, "ui", "appearance", "dark") }, func() { simctl(t, "ui", "appearance", "light") }},
		{"large", func() { simctl(t, "ui", "content_size", "accessibility-extra-large") }, func() { simctl(t, "ui", "content_size", "large") }},
		{"side", func() { do(t, "turn", "left") }, func() { do(t, "turn", "up") }},
	} {
		look.on()
		page := inChat(t)
		time.Sleep(time.Second) // The window takes on its new look.
		if runIn(t, page, "const r = document.documentElement; return r.scrollWidth <= r.clientWidth && r.clientWidth < visualViewport.width + 2") != "true" {
			t.Errorf("%s: the page is wider than the screen", look.name)
		}
		switch width := textWidth(t, page); look.name {
		case "light":
			ordinary = width
		case "large":
			onIPad := runIn(t, page, "return Math.min(screen.width, screen.height) > 600") == "true"
			if width < ordinary*1.3 && !onIPad { // An iPad's web view has one size of text.
				t.Errorf("the page's text is %.0f wide after %.0f", width, ordinary)
			}
		}
		phone.Picture(t.Context(), "chat-"+look.name)
		leave(t, page, "location.href = 'https://"+downHost+"/'")
		find(t, "Prostředí zatím neodpovídá")
		phone.Picture(t.Context(), "waiting-"+look.name)
		tap(t, "Zpět na Přehled")
		pageOf(t, "https://"+overviewHost+"/")
		tap(t, "Výsledek zkoušky")
		find(t, "Všechny časy jsou v UTC")
		time.Sleep(time.Second)
		phone.Picture(t.Context(), "result-"+look.name)
		tap(t, "Zavřít")
		look.off()
	}
}
