package testnet

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The tests need a running simulator with the app in it and ios/Driver at its side
// (simulator.sh, .github/workflows/phone-ios.yml).
var (
	udid       = flag.String("udid", "", "the simulator; without it every test is skipped")
	driverPort = flag.String("driver", "127.0.0.1:18090", "where the driver comes")
	outDir     = flag.String("out", "", "folder for pictures and logs")
	oldFile    = flag.String("old", "", "an earlier build of the app, for TestUpdateKeepsTheDevice")
	sleepFor   = flag.Duration("sleep", time.Minute, "how long the app is away in TestReturnAfterASleep")
	sleeps     = flag.Int("sleeps", 1, "how many times")
	returns    = flag.Int("returns", 3, "how many times TestReturnFromAnotherApp comes back")
	stuck      = flag.Bool("stuck", false, "the app has the 64 packet buffers its node gets stuck with, so the safety net may act")
)

// pageShown is on the screen while no screen of the app's own covers the page.
const pageShown = "Test page"

const bindAddress = "127.0.0.1"

var phone *Simulator

func TestMain(m *testing.M) {
	flag.Parse()
	if *udid == "" {
		fmt.Println("no simulator: skipped")
		os.Exit(0)
	}
	os.Exit(runAll(m))
}

func runAll(m *testing.M) int {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	dir, err := os.MkdirTemp("", "testnet")
	if err != nil {
		log.Print(err)
		return 1
	}
	defer func() { _ = os.RemoveAll(dir) }()
	if network, err = Start(ctx, bindAddress, dir); err != nil {
		log.Print(err)
		return 1
	}
	defer network.Close()
	phone = &Simulator{UDID: *udid, Out: *outDir}
	if _, err := phone.Simctl(ctx, "keychain", "add-root-cert", filepath.Join(dir, "ca.pem")); err != nil {
		log.Print(err)
		return 1
	}
	if err := phone.WaitForDriver(ctx, *driverPort); err != nil {
		log.Print(err)
		return 1
	}
	// The browser's first start takes a busy Mac longer than any test waits for a page.
	if _, err := phone.Simctl(ctx, "openurl", "https://"+foreignHost+"/first"); err != nil {
		log.Print(err)
	}
	for began := time.Now(); len(network.Sites.Seen(byBrowser(foreignHost, "/first"))) == 0; time.Sleep(time.Second) {
		if time.Since(began) > 3*time.Minute {
			log.Print("the browser opens no page")
			break
		}
	}
	return m.Run()
}

func picture(t *testing.T) {
	if !firstPicture(t) {
		return
	}
	before := crash()
	t.Cleanup(func() {
		if now := crash(); now != before {
			t.Errorf("the library ended the app:\n%s", strings.TrimPrefix(now, before))
		}
		if !t.Failed() {
			return
		}
		t.Logf("the pages lately:\n%s", network.Sites.Lately())
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		name := strings.ReplaceAll(t.Name(), "/", "-")
		phone.Picture(ctx, name)
		for _, app := range []string{appID, springboard} {
			if texts, err := phone.Do(ctx, order{Act: "texts", App: app}); err == nil {
				_ = os.WriteFile(filepath.Join(*outDir, name+"-"+app+".txt"), []byte(texts), 0o600)
			}
		}
		saveLog(ctx, name)
		// The next test starts from the first page, wherever this one got stuck.
		_, _ = phone.Simctl(ctx, "terminate", appID)
		if file, err := lastPlace(ctx); err == nil {
			_ = os.Remove(file)
		}
	})
}

// saveLog keeps what the app logged just now: the log at the end of the run no longer holds an early test.
// The window where a person places a file is another process, and only its log tells what became of a tap.
func saveLog(ctx context.Context, name string) {
	if said, err := phone.Simctl(ctx, "spawn", "log", "show", "--last", "4m", "--style", "compact", "--predicate",
		`(process == "LazurioApp" OR process CONTAINS "DocumentManager" OR process == "fileproviderd") `+
			`AND subsystem != "com.apple.dt.xctest"`); err == nil {
		_ = os.WriteFile(filepath.Join(*outDir, name+".log"), []byte(said), 0o600)
	}
}

// crash is what Go said when an error in the library ended the app (helpers/tailnet/mobile.go).
func crash() string {
	home, _ := os.UserHomeDir()
	found, _ := filepath.Glob(filepath.Join(home, "Library/Developer/CoreSimulator/Devices", *udid,
		"data/Containers/Data/Application/*/Library/Application Support/private/tailnet/library/crash"))
	said := ""
	for _, file := range found {
		data, _ := os.ReadFile(file)
		said += string(data)
	}
	return said
}

// atEnd runs what a test leaves in order after itself, when the test's own context is over.
func atEnd(t *testing.T, tidy func(context.Context)) {
	t.Helper()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		tidy(ctx)
	})
}

func do(t *testing.T, act, text string) string {
	t.Helper()
	value, err := phone.Do(within(t, 3*time.Minute), order{Act: act, Text: text})
	if err != nil {
		t.Fatal(err)
	}
	return value
}

func simctl(t *testing.T, command string, args ...string) string {
	t.Helper()
	output, err := phone.Simctl(within(t, 2*time.Minute), command, args...)
	if err != nil {
		t.Fatal(err)
	}
	return output
}

func find(t *testing.T, text string) {
	t.Helper()
	// WebKit takes its time before it gives up a page that does not answer.
	if _, err := phone.Find(within(t, 90*time.Second), "", text); err != nil {
		t.Fatal(err)
	}
}

func tap(t *testing.T, text string) { t.Helper(); tapIn(t, "", text) }

func tapIn(t *testing.T, app, text string) {
	t.Helper()
	if err := phone.Tap(within(t, 40*time.Second), app, text); err != nil {
		t.Fatal(err)
	}
}

// language is what the app starts in; one that runs keeps its own.
var language = "en"

// front brings the app to the front and gives its process.
func front(t *testing.T) int {
	t.Helper()
	pid, err := phone.Launch(within(t, 3*time.Minute), "-AppleLanguages", "("+language+")")
	if err != nil {
		t.Fatal(err)
	}
	return pid
}

// signedIn opens the app and signs its node in when it asks, the way a person does.
func signedIn(t *testing.T) {
	t.Helper()
	picture(t)
	front(t)
	if network.SignIns.Load() > 0 {
		return
	}
	find(t, "Sign in to Lazurio")
	phone.Picture(t.Context(), "sign-in")
	openSignIn(t)
	eventually(t, 2*time.Minute, "the sign-in's page in the window", func() bool {
		return network.SignIns.Load() == 1
	})
	// Nobody closes the window: the app does, once the node is in the network.
	pageOf(t, "https://"+overviewHost+"/")
	find(t, pageShown)
}

// emptied leaves the app at its first screen, as after its removal and a new installation. The
// Keychain keeps its items through that, as on a real iPhone.
func emptied(t *testing.T) {
	t.Helper()
	picture(t)
	if network.SignIns.Load() > 0 {
		asked++
	}
	installed := strings.TrimSpace(simctl(t, "get_app_container", appID, "app"))
	kept := filepath.Join(t.TempDir(), "LazurioApp.app")
	command(t, "cp", "-R", installed, kept)
	simctl(t, "uninstall", appID)
	simctl(t, "install", kept)
	front(t)
	find(t, "Sign in to Lazurio")
}

// home leaves the app as a person does.
func home(t *testing.T) {
	t.Helper()
	do(t, "home", "")
}

// kept names the files of the app that hold the text, if any.
func kept(t *testing.T, text string) string {
	t.Helper()
	data := strings.TrimSpace(simctl(t, "get_app_container", appID, "data"))
	output, _ := run(within(t, 2*time.Minute), "grep", "-rl", text, data)
	return strings.TrimSpace(output)
}

func endApp(t *testing.T) {
	t.Helper()
	simctl(t, "terminate", appID)
}

// killApp ends the app as the system does when it needs memory. The window is a part of the app here.
func killApp(t *testing.T) {
	t.Helper()
	endApp(t)
}

// allowWindow answers the system, which asks whether the app may open a sign-in.
func allowWindow(t *testing.T) {
	t.Helper()
	tapIn(t, springboard, "Continue")
}

// closeWindow closes the system's window over the app.
func closeWindow(t *testing.T) {
	t.Helper()
	tap(t, "Cancel\nClose")
}

// elsewhere goes to another app for the time, for a code or a password. The app stands still meanwhile,
// and the window with it.
func elsewhere(t *testing.T, limit time.Duration) {
	t.Helper()
	home(t)
	time.Sleep(limit)
	front(t)
}

// lastPlace is the file in which the app keeps the page it was left on.
func lastPlace(ctx context.Context) (string, error) {
	data, err := phone.Simctl(ctx, "get_app_container", appID, "data")
	return filepath.Join(strings.TrimSpace(data), "Library/Application Support/private/last-place"), err
}

// leftOn makes the page the one the app was left on.
func leftOn(t *testing.T, address string) {
	t.Helper()
	file, err := lastPlace(within(t, time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(address), 0o600); err != nil {
		t.Fatal(err)
	}
}

const signInButton = "Sign in"

// opensWindow taps a button that opens the sign-in's window, and answers the system, which asks whether
// the app may open it.
func opensWindow(t *testing.T, button string) {
	t.Helper()
	tap(t, button)
	allowWindow(t)
}

// openSignIn also answers the system, which asks whether the app may open a sign-in, once the app asked
// Lazurio Auth.
func openSignIn(t *testing.T) {
	t.Helper()
	asked := func() int {
		return len(network.Sites.Seen(func(r Request) bool {
			return r.Host == authHost && strings.HasSuffix(r.Path, "/.well-known/openid-configuration")
		}))
	}
	before := asked()
	tap(t, signInButton)
	eventually(t, 40*time.Second, "the app asks Lazurio Auth after the tap", func() bool { return asked() > before })
	allowWindow(t)
}

// toOverview leaves a screen of the app by its button.
func toOverview(t *testing.T, button string) {
	t.Helper()
	seen := func() int {
		return len(network.Sites.Seen(func(r Request) bool { return r.App && r.Host == overviewHost && r.Path == "/" }))
	}
	before := seen()
	tap(t, button)
	eventually(t, 90*time.Second, "the Overview after the tap", func() bool { return seen() > before })
	pageOf(t, "https://"+overviewHost+"/")
}

// absent checks that nothing of the app says the text.
func absent(t *testing.T, text string) {
	t.Helper()
	if _, err := phone.Find(within(t, 2*time.Second), "", text); err == nil {
		t.Errorf("on the screen: %q", text)
	}
}

// installsEarlier puts the earlier build on the phone, and gives what puts the new one over it.
func installsEarlier(t *testing.T) (update func()) {
	t.Helper()
	kept := filepath.Join(t.TempDir(), "LazurioApp.app")
	command(t, "cp", "-R", strings.TrimSpace(simctl(t, "get_app_container", appID, "app")), kept)
	simctl(t, "uninstall", appID)
	simctl(t, "install", *oldFile)
	return func() {
		endApp(t)
		simctl(t, "install", kept)
	}
}

// notified waits for the short message over the page.
func notified(t *testing.T, text string) {
	t.Helper()
	find(t, text)
	phone.Picture(t.Context(), "notice")
}

// nodeFolders names the folders in which the app keeps its devices.
func nodeFolders(t *testing.T) []string {
	t.Helper()
	data := strings.TrimSpace(simctl(t, "get_app_container", appID, "data"))
	found, _ := filepath.Glob(filepath.Join(data, "Library/Application Support/private/tailnet/library/networks/*/*"))
	names := make([]string, 0, len(found))
	for _, folder := range found {
		names = append(names, filepath.Base(folder))
	}
	return names
}

func goBack(t *testing.T) {
	t.Helper()
	do(t, "back", "")
}

// stays is empty: WebKit asks the app about every one of these requests before it sends it, so each goes
// on to the browser.
var stays = map[string]bool{}

// browserReady leaves the phone's browser running with a page it has loaded, so that a test's one action
// does not also have to start it.
func browserReady(t *testing.T) {
	t.Helper()
	address := fmt.Sprintf("/ready-%d", time.Now().UnixNano())
	simctl(t, "openurl", "https://"+foreignHost+address)
	eventually(t, 3*time.Minute, "the browser is ready", func() bool {
		return len(network.Sites.Seen(byBrowser(foreignHost, address))) > 0
	})
	front(t)
}

// openResult rests a finger at the app's top edge (ios/Trial/HiddenResult.swift).
func openResult(t *testing.T) {
	t.Helper()
	find(t, pageShown)
	do(t, "hold at the top", "")
}

// result reads the trial's screen.
func result(t *testing.T) string {
	t.Helper()
	openResult(t)
	report, err := phone.Find(within(t, 30*time.Second), "", "Všechny časy jsou v UTC")
	if err != nil {
		t.Fatal(err)
	}
	tap(t, "Zavřít")
	return report
}

// command runs a command of the Mac.
func command(t *testing.T, name string, args ...string) string {
	t.Helper()
	output, err := run(within(t, 2*time.Minute), name, args...)
	if err != nil {
		t.Fatalf("%s: %v: %s", name, err, output)
	}
	return output
}
