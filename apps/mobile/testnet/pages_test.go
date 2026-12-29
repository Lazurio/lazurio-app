//go:build !darwin

package testnet

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"image/png"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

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
	find(t, pageShown)
	runIn(t, page, "return 1")
	for _, seen := range network.Sites.Seen(func(r Request) bool { return r.Path == "/credentials" }) {
		t.Errorf("an address with credentials was opened: %+v", seen)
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
func loopback(t *testing.T, more ...string) func() []map[string]string {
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
		"chmod 755 "+place+"/loopback; exec "+place+"/loopback -cert "+place+"/cert.pem -key "+place+"/key.pem "+strings.Join(more, " "))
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

// The person sends a form that leads elsewhere and comes back to what they had written. The web view
// reports the refused form as a page that failed, and that page is still there.
func TestARefusedFormKeepsWhatWasWritten(t *testing.T) {
	page := inChat(t)
	runIn(t, page, `const f = Object.assign(document.createElement('form'), {method: 'POST', action: 'https://`+foreignHost+`/written'});
		f.innerHTML = '<textarea name="text"></textarea>';
		document.body.append(f);
		f.elements.text.value = 'half a letter';
		window.letter = f;`)
	for range 2 {
		before := len(network.Sites.Seen(byBrowser(foreignHost, "/written")))
		leave(t, page, "letter.submit()")
		eventually(t, time.Minute, "the address in the browser", func() bool {
			return len(network.Sites.Seen(byBrowser(foreignHost, "/written"))) > before
		})
		time.Sleep(2 * time.Second)
		front(t)
		answers(t, page)
		time.Sleep(3 * time.Second) // A page that loads anew is there by now.
		find(t, pageShown)
		if text := runIn(t, page, "return letter.elements.text.value"); text != "half a letter" {
			t.Errorf("what is left of the text: %q", text)
		}
	}
	path := strings.TrimPrefix(page.Address, "https://"+chatHost)
	loads := network.Sites.Seen(func(r Request) bool { return byApp(chatHost)(r) && r.Path == path })
	if len(loads) != 1 {
		t.Errorf("the page was loaded %d times", len(loads))
	}
}

// The app asks an Environment that does not answer again every 15 seconds, but never while its
// answer is still on the way.
func TestASlowPageOpensAfterAll(t *testing.T) {
	const slow = "/slow"
	page := inChat(t)
	leave(t, page, "setTimeout(() => { location.href = '"+slow+"' }, 3000)")
	environmentStops(t)
	find(t, "The Environment does not answer yet")
	asked := func() int {
		return len(network.Sites.Seen(func(r Request) bool { return byApp(chatHost)(r) && r.Path == slow }))
	}
	network.Sites.Wait(chatHost+slow, 17*time.Second)
	before, began := asked(), time.Now()
	environmentStarts(t)
	if _, err := network.Sites.Page(within(t, 90*time.Second), chat+strings.TrimPrefix(slow, "/")); err != nil {
		t.Fatalf("asked %d times: %v", asked()-before, err)
	}
	t.Logf("a page that needs 17 s is there %.1f s after its Environment", time.Since(began).Seconds())
	if again := asked() - before; again != 1 {
		t.Errorf("the slow page was asked for %d times", again)
	}
	find(t, pageShown)
}

// Five seconds after the browser's window covered the app, the system takes the network from an app
// that nobody needs. The first sign-in then ends without the app: not even the node hears of it. Here
// the browser has to start for it, too.
func TestSignInBehindTheBrowser(t *testing.T) {
	auth(t, func(a *Auth) { a.thinks = 15 * time.Second })
	network.Sites.Auth.EndSessions()
	emptied(t)
	shell(t, "am force-stop com.android.chrome")
	signIn(t)
	privatePage(t)
}

// A person looks for a password and a code while the app is behind the browser's window, where the
// system stops an app that nobody needs. The return of the sign-in still finds it.
func TestSignInThatTakesLong(t *testing.T) {
	const thinks = 100 * time.Second
	auth(t, func(a *Auth) { a.thinks = thinks })
	signedIn(t)
	network.Sites.Auth.EndSessions()
	toPrivate(t)
	signsInAgain(t)
	process := appProcess(t)
	time.Sleep(thinks - 15*time.Second)
	t.Logf("behind the window: importance %s", shell(t, "cat /proc/"+process+"/oom_score_adj; dumpsys activity processes | grep -i 'frozen\\|freeze' | head -5"))
	if _, err := network.Sites.Page(within(t, 90*time.Second), chatPrivate); err != nil {
		t.Fatal(err)
	}
	find(t, pageShown)
}

func TestFiles(t *testing.T) {
	page := privatePage(t) // The file is only for the page's own session.
	shell(t, "rm -f /sdcard/Download/trial*.bin")
	leave(t, page, "location.href = '/file.bin'")
	tap(t, "SAVE")
	// The phone names the file "trial (1).bin" while it still remembers one that is gone.
	name, last := "", ""
	t.Cleanup(func() {
		if t.Failed() {
			t.Logf("files in the phone, wanted %s:\n%s", network.Sites.FileSum(), last)
		}
	})
	eventually(t, 40*time.Second, "the whole file in the phone", func() bool {
		last, _ = phone.Shell(within(t, 10*time.Second), "ls -l /sdcard/Download; sha256sum /sdcard/Download/trial*.bin")
		for _, line := range strings.Split(last, "\n") {
			if sum, path, ok := strings.Cut(strings.TrimSpace(line), "  "); ok && sum == network.Sites.FileSum() {
				name = filepath.Base(path)
			}
		}
		return name != ""
	})

	page = inChat(t)
	tapped(t, page, `const i = Object.assign(document.createElement('input'), {type: 'file', multiple: true});
		i.onchange = async () => {
			const form = new FormData();
			for (const file of i.files) form.append('file', file);
			await fetch('/upload', {method: 'POST', body: form});
		};
		i.click();`)
	tap(t, name)
	eventually(t, 40*time.Second, "the file at the Environment", func() bool {
		uploads := network.Sites.Uploads()
		if len(uploads) == 0 {
			// The picker loses a tap while it still opens.
			ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
			defer cancel()
			_ = phone.Tap(ctx, name)
		}
		return len(uploads) == 1 && uploads[0] == network.Sites.FileSum()
	})

	// A file the page made itself cannot be saved without a way from pages to the app. The app says
	// so and stays where it was.
	page = inChat(t)
	tapped(t, page, `const a = document.createElement('a');
		a.href = URL.createObjectURL(new Blob(['made by the page'])); a.download = 'made.txt'; a.click();`)
	time.Sleep(2 * time.Second)
	find(t, pageShown)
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
	find(t, pageShown)
	shell(t, "cmd window user-rotation lock 0")
	eventually(t, 20*time.Second, "the page stands", func() bool {
		return runIn(t, page, "return visualViewport.height") == full
	})
	tapped(t, page, `const i = document.createElement('input'); document.body.append(i); i.focus();`)
	eventually(t, 20*time.Second, "the keyboard takes its place from the page", func() bool {
		return runIn(t, page, "return visualViewport.height < "+full+" * 0.8") == "true"
	})
	find(t, pageShown)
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
		eventually(t, 10*time.Second, "the page is drawn", func() bool {
			phone.Picture(t.Context(), "chat-"+look.name)
			return drawn(filepath.Join(phone.Out, "chat-"+look.name+".png"))
		})
		leave(t, page, "location.href = 'https://"+downHost+"/'")
		find(t, "Prostředí zatím neodpovídá")
		phone.Picture(t.Context(), "waiting-"+look.name)
		tap(t, "Zpět na Přehled")
		pageOf(t, "https://"+overviewHost+"/")
		openResult(t)
		find(t, "Všechny časy jsou v UTC")
		phone.Picture(t.Context(), "result-"+look.name)
		shell(t, "input keyevent BACK")
		if look.off != "" {
			shell(t, look.off)
		}
	}
	shell(t, "cmd connectivity airplane-mode enable")
	find(t, "Bez připojení")
	phone.Picture(t.Context(), "page-offline")
	shell(t, "am force-stop "+appID)
	front(t)
	find(t, "Jste bez připojení")
	phone.Picture(t.Context(), "offline")
	shell(t, "cmd connectivity airplane-mode disable")
	pageOf(t, "https://"+overviewHost+"/")
}

// drawn tells whether the middle of the picture holds more than one colour, as the page's words do.
func drawn(file string) bool {
	data, err := os.ReadFile(file)
	if err != nil {
		return false
	}
	picture, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return false
	}
	size := picture.Bounds()
	first := picture.At(size.Dx()/5, size.Dy()/5)
	for y := size.Dy() / 5; y < size.Dy()*4/5; y++ {
		for x := size.Dx() / 5; x < size.Dx()*4/5; x++ {
			if picture.At(x, y) != first {
				return true
			}
		}
	}
	return false
}
