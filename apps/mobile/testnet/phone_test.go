//go:build !darwin

package testnet

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"strings"
	"testing"
	"time"
)

// The tests need a running emulator that asks the test network for names
// (.github/workflows/phone-android.yml), and the emulator's build of the app.
var (
	appFile = flag.String("app", "", "the debug APK; without it every test is skipped")
	bind    = flag.String("bind", "172.17.0.1", "this computer's address for the test network")
	serial  = flag.String("serial", "emulator-5554", "the emulator")
	outDir  = flag.String("out", "", "folder for pictures and logs")
	oldFile = flag.String("old", "", "an earlier build with the same key, for TestUpdateKeepsTheDevice")
)

var (
	phone Phone
)

func TestMain(m *testing.M) {
	flag.Parse()
	if *appFile == "" {
		fmt.Println("no emulator: skipped")
		os.Exit(0)
	}
	os.Exit(run(m))
}

func run(m *testing.M) int {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	dir, err := os.MkdirTemp("", "testnet")
	if err != nil {
		log.Print(err)
		return 1
	}
	defer func() { _ = os.RemoveAll(dir) }()
	if network, err = Start(ctx, *bind, dir); err != nil {
		log.Print(err)
		return 1
	}
	defer network.Close()
	phone = Phone{Serial: *serial, Out: *outDir}
	if err := phone.Trust(ctx, dir+"/ca.pem"); err != nil {
		log.Print(err)
		return 1
	}
	if _, err := phone.ADB(ctx, "install", "-r", *appFile); err != nil {
		log.Print(err)
		return 1
	}
	return m.Run()
}

func picture(t *testing.T) {
	if !firstPicture(t) {
		return
	}
	before := crash()
	t.Cleanup(func() {
		if now := crash(); now != before && now != "" {
			t.Errorf("the library ended the app:\n%s", strings.TrimPrefix(now, before))
		}
		if t.Failed() {
			t.Logf("the pages lately:\n%s", network.Sites.Lately())
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			phone.Picture(ctx, strings.ReplaceAll(t.Name(), "/", "-"))
			// The next test starts from the first page, wherever this one got stuck.
			_, _ = phone.Shell(ctx, "am force-stop "+appID+"; run-as "+appID+" rm -f no_backup/last-place")
		}
	})
}

const crashFile = "crash"

// crash is what Go said when an error in the library ended the app (helpers/tailnet/mobile.go).
func crash() string {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	said, err := phone.Shell(ctx, "run-as "+appID+" cat no_backup/tailnet/library/"+crashFile)
	if err != nil {
		return "" // The app never ran, or everything was taken from it.
	}
	return said
}

func shell(t *testing.T, command string) string {
	t.Helper()
	output, err := phone.Shell(within(t, time.Minute), command)
	if err != nil {
		t.Fatal(err)
	}
	return output
}

func find(t *testing.T, text string) {
	t.Helper()
	if _, err := phone.Find(within(t, 40*time.Second), text); err != nil {
		t.Fatal(err)
	}
}

func tap(t *testing.T, text string) {
	t.Helper()
	if err := phone.Tap(within(t, 40*time.Second), text); err != nil {
		t.Fatal(err)
	}
}

// tapInPicker taps once, when the system's picker is ready for it: its window has the focus
// and the text stands where it stood a moment ago. While it opens, a tap is lost.
func tapInPicker(t *testing.T, text string) {
	t.Helper()
	var before string
	eventually(t, time.Minute, "the picker at rest with "+text, func() bool {
		ctx := within(t, 10*time.Second)
		focus, err := phone.Shell(ctx, "dumpsys window | grep mCurrentFocus")
		if err != nil || !strings.Contains(focus, "documentsui") {
			before = ""
			return false
		}
		found, err := phone.Find(ctx, text)
		if err != nil {
			return false
		}
		last := before
		before = found.Bounds
		return last == before
	})
	tap(t, text)
}

// browserReady leaves the phone's browser running with a page it has loaded, so that a test's one action
// does not also have to start it: on a busy computer the system ends a browser that starts too slowly.
func browserReady(t *testing.T) {
	t.Helper()
	address := fmt.Sprintf("/ready-%d", time.Now().UnixNano())
	eventually(t, 3*time.Minute, "the browser is ready", func() bool {
		shell(t, "am start -W -a android.intent.action.VIEW -d https://"+foreignHost+address+" com.android.chrome")
		for range 30 {
			if len(network.Sites.Seen(byBrowser(foreignHost, address))) > 0 {
				return true
			}
			time.Sleep(time.Second)
		}
		return false
	})
	time.Sleep(2 * time.Second) // Its window is drawn, and the system no longer waits for it.
	front(t)
}

// front brings the app to the front as the launcher does.
func front(t *testing.T) {
	t.Helper()
	shell(t, "am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n "+appStart)
}

// signedIn opens the app and signs its node in when it asks, the way a person does.
func signedIn(t *testing.T) {
	t.Helper()
	picture(t)
	front(t)
	if network.SignIns.Load() == 0 {
		signIn(t)
	}
}

// anew takes everything from the app, as after its removal, and signs its node in again.
func anew(t *testing.T) {
	t.Helper()
	emptied(t)
	signIn(t)
}

// emptied leaves the app at its first screen.
func emptied(t *testing.T) {
	t.Helper()
	picture(t)
	if network.SignIns.Load() > 0 {
		asked++
	}
	shell(t, "pm clear "+appID)
	front(t)
	find(t, "Sign in to Lazurio")
}

func signIn(t *testing.T) {
	t.Helper()
	before := network.SignIns.Load()
	find(t, "Sign in to Lazurio")
	openSignIn(t)
	joins(t, before)
	// Nobody leaves the window: the app comes back over it, once the node is in the network.
	pageOf(t, "https://"+overviewHost+"/")
	find(t, pageShown)
	// Otherwise crash would find nothing without a word.
	shell(t, "run-as "+appID+" ls no_backup/tailnet/library/"+crashFile)
}

// home leaves the app as a person does.
func home(t *testing.T) {
	t.Helper()
	shell(t, "input keyevent HOME")
}

// kept names the files of the app that hold the text, if any.
func kept(t *testing.T, text string) string {
	t.Helper()
	return strings.TrimSpace(shell(t, "run-as "+appID+" sh -c 'grep -rl \""+text+"\" . 2>/dev/null; true'"))
}

// endApp ends the app as the system's settings do.
func endApp(t *testing.T) {
	t.Helper()
	shell(t, "am force-stop "+appID)
}

// killApp ends the app's process alone, as the system does when it needs memory: the browser's window
// stays over what was the app.
func killApp(t *testing.T) {
	t.Helper()
	process := strings.TrimSpace(shell(t, "pidof "+appID))
	shell(t, "su 0 kill -9 "+process)
}

// allowWindow is nothing on Android: the system does not ask whether the app may open a sign-in.
func allowWindow(*testing.T) {}

// closeWindow closes the browser's window over the app.
func closeWindow(t *testing.T) {
	t.Helper()
	goBack(t)
}

// elsewhere stays in the window: the app is behind it, which is what Android freezes an app for.
func elsewhere(*testing.T, time.Duration) {}

const signInButton = "Sign in with the browser"

func openSignIn(t *testing.T) { t.Helper(); opensWindow(t, signInButton) }

// opensWindow taps a button that opens the sign-in's window.
func opensWindow(t *testing.T, button string) { t.Helper(); tap(t, button) }

// absent checks that nothing on the screen says the text.
func absent(t *testing.T, text string) {
	t.Helper()
	root, err := phone.screen(within(t, 20*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if said := strings.Join(root.texts(), "\n"); strings.Contains(said, text) {
		t.Errorf("on the screen: %s", said)
	}
}

// installsEarlier puts the earlier build on the phone, and gives what puts the new one over it.
func installsEarlier(t *testing.T) (update func()) {
	t.Helper()
	install := func(args ...string) {
		if output, err := phone.ADB(within(t, 2*time.Minute), args...); err != nil {
			t.Fatal(output)
		}
		t.Log(strings.TrimSpace(shell(t, "dumpsys package "+appID+" | grep versionCode=")))
	}
	shell(t, "pm uninstall "+appID)
	install("install", *oldFile)
	return func() { install("install", "-r", *appFile) }
}

// notified waits for the short message over the page. Only the system knows of it: uiautomator does not
// see its window.
func notified(t *testing.T, text string) {
	t.Helper()
	eventually(t, 2*time.Minute, "the message "+text, func() bool {
		return strings.Contains(shell(t, "dumpsys notification | grep -A 9 'Toast Queue'; true"), text)
	})
	phone.Picture(t.Context(), "notice")
}

// nodeFolders names the folders in which the app keeps its devices.
func nodeFolders(t *testing.T) []string {
	t.Helper()
	return strings.Fields(shell(t, "run-as "+appID+" sh -c 'ls -d no_backup/tailnet/library/networks/*/* | xargs -n 1 basename'"))
}

func goBack(t *testing.T) {
	t.Helper()
	shell(t, "input keyevent BACK")
}

// stays are the forms of TestWhereAPageMayGo that lead nowhere: the page's policy stops them, as the web
// view would send them to the other site before the app heard of it (PagePolicy.kt).
var stays = map[string]bool{"post307": true, "post308": true}

// pageShown is on the screen while no screen of the app's own covers the page.
const pageShown = pageTitle

func openResult(t *testing.T) {
	t.Helper()
	if err := phone.HoldAtTheTop(within(t, 40*time.Second)); err != nil {
		t.Fatal(err)
	}
}

// result reads the trial's screen.
func result(t *testing.T) string {
	t.Helper()
	openResult(t)
	found, err := phone.Find(within(t, 30*time.Second), "Všechny časy jsou v UTC")
	if err != nil {
		t.Fatal(err)
	}
	shell(t, "input keyevent BACK")
	return found.Text
}
