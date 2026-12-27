package testnet

import (
	"context"
	"errors"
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
)

var (
	network *Network
	phone   Phone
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

// within gives a test's step its time and keeps a picture of the screen when the test fails.
func within(t *testing.T, limit time.Duration) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), limit)
	t.Cleanup(cancel)
	return ctx
}

func picture(t *testing.T) {
	t.Cleanup(func() {
		if t.Failed() {
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			phone.Picture(ctx, strings.ReplaceAll(t.Name(), "/", "-"))
			// The next test starts from the first page, wherever this one got stuck.
			_, _ = phone.Shell(ctx, "am force-stop "+appID)
		}
	})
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

// front brings the app to the front as the launcher does.
func front(t *testing.T) {
	t.Helper()
	shell(t, "am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n "+appStart)
}

func pageOf(t *testing.T, address string) *Page {
	t.Helper()
	page, err := network.Sites.Page(within(t, 40*time.Second), address)
	if err != nil {
		t.Fatal(err)
	}
	return page
}

// runIn runs the code in the very page the test got, also when its connection is a new one.
func runIn(t *testing.T, page *Page, code string) string {
	t.Helper()
	ctx := within(t, 15*time.Second)
	value, err := network.Sites.Run(ctx, network.Sites.again(page), code)
	for errors.Is(err, errGone) && ctx.Err() == nil {
		time.Sleep(200 * time.Millisecond)
		value, err = network.Sites.Run(ctx, network.Sites.again(page), code)
	}
	if err != nil {
		t.Fatalf("%s: %v", code, err)
	}
	return value
}

// leave runs code that takes the page away, so its answer may never come.
func leave(t *testing.T, page *Page, code string) {
	t.Helper()
	runIn(t, page, "setTimeout(() => { "+code+" }, 50)")
}

// tapped runs the code in the page by a person's tap, which a new window needs.
func tapped(t *testing.T, page *Page, code string) {
	t.Helper()
	runIn(t, page, "window.tapped = () => { window.tapped = undefined; "+code+" }")
	tap(t, "Test page")
}

// eventually waits until the condition holds.
func eventually(t *testing.T, limit time.Duration, what string, holds func() bool) {
	t.Helper()
	for deadline := time.Now().Add(limit); time.Now().Before(deadline); time.Sleep(200 * time.Millisecond) {
		if holds() {
			return
		}
	}
	t.Fatalf("not in %s: %s", limit, what)
}

// signedIn opens the app and signs its node in when it asks, the way a person does.
func signedIn(t *testing.T) {
	t.Helper()
	picture(t)
	front(t)
	if network.SignIns.Load() > 0 {
		return
	}
	find(t, "Sign in to your Organization")
	tap(t, "Sign in with the browser")
	eventually(t, time.Minute, "the sign-in's page in the browser", func() bool {
		return network.SignIns.Load() == 1
	})
	front(t)
	pageOf(t, "https://"+overviewHost+"/")
	find(t, "Overview")
}

const chat = "https://" + chatHost + "/"

// visits gives every page of the Chat an address of its own.
var visits int

// inChat leaves the app in front with a fresh page of the Chat of the test Environment.
func inChat(t *testing.T) *Page {
	t.Helper()
	signedIn(t)
	visits++
	path := fmt.Sprintf("%s-%d", strings.ReplaceAll(t.Name(), "/", "-"), visits)
	// Wherever an earlier test ended, one of these pages is there. Right after a start it may still
	// be the page of the process before.
	eventually(t, 40*time.Second, "a page to leave for the Chat", func() bool {
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		page, err := network.Sites.Page(ctx, "https://")
		if err != nil {
			return false
		}
		_, err = network.Sites.Run(ctx, page, "setTimeout(() => { location.href = '"+chat+path+"' }, 50)")
		return err == nil
	})
	page := pageOf(t, chat+path)
	find(t, "Bob · Chat")
	return page
}

// result reads the trial's screen.
func result(t *testing.T) string {
	t.Helper()
	tap(t, "Výsledek zkoušky")
	found, err := phone.Find(within(t, 30*time.Second), "Všechny časy jsou v UTC")
	if err != nil {
		t.Fatal(err)
	}
	shell(t, "input keyevent BACK")
	return found.Text
}

func byApp(host string) func(Request) bool {
	return func(r Request) bool { return r.App && strings.HasSuffix(r.Host, host) }
}

func byBrowser(host, path string) func(Request) bool {
	return func(r Request) bool { return !r.App && r.Host == host && r.Path == path }
}
