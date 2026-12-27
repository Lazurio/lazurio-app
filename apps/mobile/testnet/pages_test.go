package testnet

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestSignInOfTheNode(t *testing.T) {
	signedIn(t)
	inChat(t)
	if got := network.SignIns.Load(); got != 1 {
		t.Errorf("%d sign-ins, want 1", got)
	}
}

// What a page of Lazurio tries to open, and where it ends. The app itself must never ask the other
// site for anything, unless the case says that it is a known gap.
func TestWhereAPageMayGo(t *testing.T) {
	const foreign = "https://" + foreignHost
	form := func(method, action, target string) string {
		return `const f = document.createElement('form');
			f.method = '` + method + `'; f.action = '` + action + `'; f.target = '` + target + `';
			f.innerHTML = '<input name="written" value="by-the-person">';
			document.body.append(f); f.submit();`
	}
	for name, status := range map[string]int{
		"redirect": http.StatusFound, "post302": http.StatusFound, "post303": http.StatusSeeOther,
		"post307": http.StatusTemporaryRedirect, "post308": http.StatusPermanentRedirect,
		"frame302": http.StatusFound,
	} {
		network.Sites.Redirect(chat+name, status, foreign+"/"+name)
	}
	cases := []struct {
		name, code string
		tap        bool
		browser    bool   // the phone's browser opens the address
		reaches    string // the known gap: the app's request reaches the site by this method
	}{
		{name: "link", code: "location.href = '" + foreign + "/link'", browser: true},
		{name: "post", code: form("POST", foreign+"/post", ""), browser: true},
		{name: "redirect", code: "location.href = '/redirect'", browser: true},
		{name: "post302", code: form("POST", "/post302", ""), browser: true},
		{name: "post303", code: form("POST", "/post303", ""), browser: true},
		{name: "post307", code: form("POST", "/post307", ""), reaches: http.MethodPost},
		{name: "post308", code: form("POST", "/post308", ""), reaches: http.MethodPost},
		{name: "frame", code: "document.body.append(Object.assign(document.createElement('iframe'), {src: '" + foreign + "/frame'}))"},
		{name: "frame302", code: "document.body.append(Object.assign(document.createElement('iframe'), {src: '/frame302'}))", reaches: http.MethodGet},
		{name: "framepost", code: "document.body.append(Object.assign(document.createElement('iframe'), {name: 'inside'}));" + form("POST", foreign+"/framepost", "inside")},
		{name: "window", code: "window.open('" + foreign + "/window')", tap: true, browser: true},
		{name: "windowpost", code: form("POST", foreign+"/windowpost", "_blank"), tap: true, browser: true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			page := inChat(t)
			if c.tap {
				tapped(t, page, c.code)
			} else {
				leave(t, page, c.code)
			}
			if c.browser {
				eventually(t, 40*time.Second, "the address in the browser", func() bool {
					return len(network.Sites.Seen(byBrowser(foreignHost, "/"+c.name))) > 0
				})
				front(t)
			} else {
				time.Sleep(3 * time.Second)
			}
			seen := network.Sites.Seen(func(r Request) bool {
				return byApp(foreignHost)(r) && strings.HasPrefix(r.Path, "/"+c.name) &&
					(len(r.Path) == len(c.name)+1 || r.Path[len(c.name)+1] == '?')
			})
			switch {
			case c.reaches == "" && len(seen) > 0:
				t.Errorf("the app asked another site: %+v", seen)
			case c.reaches != "" && len(seen) == 0:
				t.Errorf("the known gap is closed; say so in the README and here")
			case c.reaches != "" && seen[0].Method != c.reaches:
				t.Errorf("the gap is another one: %+v", seen)
			}
			if c.reaches == http.MethodPost {
				// The other site's page is taken off the screen, and the way back works.
				find(t, "The page did not load")
				tap(t, "Back to the Overview")
				pageOf(t, "https://"+overviewHost+"/")
				return
			}
			find(t, "Bob · Chat")
			runIn(t, page, "return location.href")
		})
	}
}

func TestWindowsOfLazurioOpenInPlace(t *testing.T) {
	page := inChat(t)
	tapped(t, page, "window.open('/second')")
	pageOf(t, chat+"second")

	// The Launchpad opens an empty window first and sends it to the application later.
	page = pageOf(t, chat+"second")
	tapped(t, page, "const w = window.open('about:blank'); setTimeout(() => { w.location = 'https://"+appsHost+"/third' }, 1500)")
	pageOf(t, "https://"+appsHost+"/third")
	find(t, "Bob · Apps")
}

func TestOtherSchemesOpenNothing(t *testing.T) {
	page := inChat(t)
	for _, address := range []string{
		"intent://settings/#Intent;action=android.settings.SETTINGS;end",
		"intent:#Intent;component=" + appID + "/io.lazurio.app.trial.TrialActivity;end",
		"file:///data/data/" + appID + "/", "content://settings/system", "tel:112",
		"https://user:password@" + chatHost + "/", "https://user@" + foreignHost + "/credentials",
	} {
		leave(t, page, "location.href = '"+address+"'")
	}
	time.Sleep(2 * time.Second)
	find(t, "Bob · Chat")
	runIn(t, page, "return 1")
	for _, seen := range network.Sites.Seen(func(r Request) bool { return r.Path == "/credentials" }) {
		t.Errorf("an address with credentials was opened: %+v", seen)
	}
}

// A page's sign-in through Lazurio Auth and GitHub, what the app refuses inside it, and that
// nothing of it stays in the history.
func TestWebSignIn(t *testing.T) {
	const gitHub = "https://" + gitHubHost
	sites := network.Sites
	sites.Redirect(envHost+"/oauth2/start", http.StatusFound, "https://"+authHost+"/realms/workspace/auth")
	sites.Redirect(authHost+"/realms/workspace/auth", http.StatusFound, gitHub+"/login")
	sites.Redirect(gitHubHost+"/session", http.StatusFound, "https://"+authHost+"/broker")
	sites.Redirect(authHost+"/broker", http.StatusFound, "https://"+envHost+"/oauth2/callback")
	sites.Redirect(envHost+"/oauth2/callback", http.StatusFound, chat+"private")

	sites.EndSession()
	page := inChat(t)
	leave(t, page, "location.href = '"+gitHub+"/login'")
	eventually(t, 40*time.Second, "GitHub without a sign-in in the browser", func() bool {
		return len(sites.Seen(byBrowser(gitHubHost, "/login"))) > 0
	})
	front(t)
	if seen := sites.Seen(byApp(gitHubHost)); len(seen) > 0 {
		t.Errorf("GitHub opened in the app without a sign-in: %+v", seen)
	}

	leave(t, page, "location.href = '/private'")
	page = pageOf(t, gitHub+"/login")
	find(t, "Signing in at "+gitHubHost)
	leave(t, page, "location.href = 'https://"+googleHost+"/o/oauth2/auth'")
	find(t, "Signing in through "+googleHost)
	if seen := sites.Seen(byApp(googleHost)); len(seen) > 0 {
		t.Errorf("the app asked Google: %+v", seen)
	}
	tap(t, "Back to GitHub")
	leave(t, page, `const f = document.createElement('form'); f.method = 'POST'; f.action = '/session';
		document.body.append(f); f.submit();`)
	pageOf(t, chat+"private")
	find(t, "Bob · Chat")
	shell(t, "input keyevent BACK")
	pageOf(t, "https://"+overviewHost+"/")
	find(t, "Overview")
	for _, page := range sites.addresses() {
		if strings.HasPrefix(page, gitHub) {
			t.Error("the way back led into the sign-in")
		}
	}
}

// Another app on the phone asks for the proxy's password under the proxy's own name. No page can
// lead the web view to it by the phone's own addresses, and where a name leads there, the password
// is not given.
func TestNoOtherAppGetsTheProxyPassword(t *testing.T) {
	page := inChat(t)
	got := loopback(t)
	targets := []string{
		"127.0.0.1", "localhost", "a.localhost", "[::1]", "0.0.0.0", "[::]", "[::ffff:127.0.0.1]",
		"127.1.2.3", "10.0.2.15", loopbackHost,
	}
	for _, host := range targets {
		for _, base := range []string{
			"https://" + host + ":18443", "http://" + host + ":18080", "http://" + host + ":18443",
		} {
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
	for host := range reached {
		if host != loopbackHost+":18443" {
			t.Errorf("a page reached the phone's own address %s", host)
		}
	}
	// The proxy still knows the app after all the questions.
	runIn(t, page, "return (await fetch('/after')).status")
}

// loopback runs the other app on the phone and gives what it has seen so far.
func loopback(t *testing.T) func() []map[string]string {
	t.Helper()
	ctx := within(t, 5*time.Minute)
	dir := t.TempDir()
	build := exec.CommandContext(ctx, "go", "build", "-o", filepath.Join(dir, "loopback"), "./loopback")
	build.Env = append(os.Environ(), "GOOS=linux", "GOARCH=amd64", "CGO_ENABLED=0")
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, output)
	}
	certificate, err := network.Leaf(
		[]string{"localhost", "a.localhost", loopbackHost},
		[]net.IP{
			net.IPv4(127, 0, 0, 1), net.IPv4(127, 1, 2, 3), net.IPv6loopback, net.IPv4zero,
			net.IPv6zero, net.IPv4(10, 0, 2, 15),
		})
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
	const place = "/data/local/tmp/loopback"
	shell(t, "rm -rf "+place)
	if _, err := phone.ADB(ctx, "push", dir, place); err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(ctx, "adb", "-s", phone.Serial, "shell", "-tt",
		"chmod 755 "+place+"/loopback; exec "+place+"/loopback -cert "+place+"/cert.pem -key "+place+"/key.pem")
	output, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = command.Process.Kill(); _ = command.Wait() })
	var mu sync.Mutex
	var seen []map[string]string
	go func() {
		for lines := bufio.NewScanner(output); lines.Scan(); {
			var request map[string]string
			if json.Unmarshal(bytes.TrimSpace(lines.Bytes()), &request) == nil {
				mu.Lock()
				seen = append(seen, request)
				mu.Unlock()
			}
		}
	}()
	eventually(t, 20*time.Second, "the other app listens", func() bool {
		return strings.Contains(shell(t, "ss -ltn 2>/dev/null || netstat -ltn"), ":18443")
	})
	return func() []map[string]string {
		mu.Lock()
		defer mu.Unlock()
		return append([]map[string]string(nil), seen...)
	}
}

func TestFiles(t *testing.T) {
	TestWebSignIn(t) // The file is only for the page's own session.
	page := inChat(t)
	shell(t, "rm -f /sdcard/Download/trial*.bin")
	leave(t, page, "location.href = '/file.bin'")
	tap(t, "SAVE")
	eventually(t, 40*time.Second, "the whole file in the phone", func() bool {
		sum, err := phone.Shell(within(t, 10*time.Second), "sha256sum /sdcard/Download/trial.bin")
		return err == nil && strings.HasPrefix(sum, network.Sites.FileSum())
	})

	page = inChat(t)
	tapped(t, page, `const i = Object.assign(document.createElement('input'), {type: 'file', multiple: true});
		i.onchange = async () => {
			const form = new FormData();
			for (const file of i.files) form.append('file', file);
			await fetch('/upload', {method: 'POST', body: form});
		};
		i.click();`)
	tap(t, "trial.bin")
	eventually(t, 40*time.Second, "the file at the Environment", func() bool {
		uploads := network.Sites.Uploads()
		if len(uploads) == 0 {
			// The picker loses a tap while it still opens.
			ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
			defer cancel()
			_ = phone.Tap(ctx, "trial.bin")
		}
		return len(uploads) == 1 && uploads[0] == network.Sites.FileSum()
	})

	// A file the page made itself cannot be saved without a way from pages to the app. The app says
	// so and stays where it was.
	page = inChat(t)
	tapped(t, page, `const a = document.createElement('a');
		a.href = URL.createObjectURL(new Blob(['made by the page'])); a.download = 'made.txt'; a.click();`)
	time.Sleep(2 * time.Second)
	find(t, "Bob · Chat")
	runIn(t, page, "return 1")
}

func TestThePageSurvivesTheScreen(t *testing.T) {
	page := inChat(t)
	full := runIn(t, page, "return visualViewport.height")
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		_, _ = phone.Shell(ctx, "cmd window user-rotation free; cmd uimode night no")
	})
	shell(t, "cmd window user-rotation lock 1; cmd uimode night yes")
	eventually(t, 20*time.Second, "the page lies on its side", func() bool {
		return runIn(t, page, "return innerWidth > innerHeight && matchMedia('(prefers-color-scheme: dark)').matches") == "true"
	})
	find(t, "Bob · Chat")
	shell(t, "cmd window user-rotation lock 0")
	eventually(t, 20*time.Second, "the page stands", func() bool {
		return runIn(t, page, "return visualViewport.height") == full
	})
	tapped(t, page, `const i = document.createElement('input'); document.body.append(i); i.focus();`)
	eventually(t, 20*time.Second, "the keyboard takes its place from the page", func() bool {
		return runIn(t, page, "return visualViewport.height < "+full+" * 0.8") == "true"
	})
	find(t, "Bob · Chat")
	shell(t, "input keyevent BACK")
	// The same page all the time: nothing loaded it again.
	runIn(t, page, "return 1")
}

// Pictures of the screens in Czech for a person's eyes: light and dark, large text, on its side,
// and as large as a tablet.
func TestPicturesOfTheScreens(t *testing.T) {
	inChat(t)
	afterwards(t, "cmd locale set-app-locales "+appID+" --locales ''; cmd uimode night no; settings put system font_scale 1.0; wm size reset; wm density reset; cmd window user-rotation free; cmd connectivity airplane-mode disable")
	shell(t, "cmd locale set-app-locales "+appID+" --locales cs-CZ")
	front(t)
	for _, look := range []struct{ name, on, off string }{
		{"light", "cmd uimode night no", ""},
		{"dark", "cmd uimode night yes", "cmd uimode night no"},
		{"large", "settings put system font_scale 1.5", "settings put system font_scale 1.0"},
		{"side", "cmd window user-rotation lock 1", "cmd window user-rotation lock 0"},
		{"tablet", "wm size 1600x2560; wm density 240", "wm size reset; wm density reset"},
	} {
		shell(t, look.on)
		time.Sleep(3 * time.Second) // The window takes on its new look.
		page := inChat(t)
		phone.Picture(t.Context(), "chat-"+look.name)
		leave(t, page, "location.href = 'https://"+downHost+"/'")
		find(t, "Prostředí zatím neodpovídá")
		phone.Picture(t.Context(), "waiting-"+look.name)
		tap(t, "Zpět na Přehled")
		pageOf(t, "https://"+overviewHost+"/")
		tap(t, "Výsledek zkoušky")
		find(t, "Všechny časy jsou v UTC")
		phone.Picture(t.Context(), "result-"+look.name)
		shell(t, "input keyevent BACK")
		if look.off != "" {
			shell(t, look.off)
		}
	}
	shell(t, "cmd connectivity airplane-mode enable")
	find(t, "Bez připojení")
	phone.Picture(t.Context(), "strip-offline")
	shell(t, "am force-stop "+appID)
	front(t)
	find(t, "Jste bez připojení")
	phone.Picture(t.Context(), "offline")
	shell(t, "cmd connectivity airplane-mode disable")
	pageOf(t, "https://"+overviewHost+"/")
}
