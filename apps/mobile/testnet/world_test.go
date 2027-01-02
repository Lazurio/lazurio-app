package testnet

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

// What the tests of both phones share: the pages of the test world and what they do.

var network *Network

// pictured keeps the one picture of a failed test: it is asked for at every way into the app, and a
// second one would show the screen after the app was ended for the next test.
var pictured = map[*testing.T]bool{}

func firstPicture(t *testing.T) bool {
	first := !pictured[t]
	pictured[t] = true
	return first
}

// asked is how many times the node had a reason to ask for a sign-in: once at first, and again after
// its access was taken away.
var asked int64 = 1

// within gives a test's step its time and keeps a picture of the screen when the test fails.
func within(t *testing.T, limit time.Duration) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), limit)
	t.Cleanup(cancel)
	return ctx
}

// pageOf waits for the page. A page of another site gets a process of its own, and a busy Mac once took
// 42 seconds to start one that it starts in one otherwise.
func pageOf(t *testing.T, address string) *Page {
	t.Helper()
	began := time.Now()
	page, err := network.Sites.Page(within(t, 90*time.Second), address)
	if err != nil {
		t.Fatal(err)
	}
	if took := time.Since(began); took > 20*time.Second {
		t.Logf("SLOW: %s was there after %.0f s", address, took.Seconds())
	}
	return page
}

// runIn runs the code in the very page the test got, also when its connection is a new one.
func runIn(t *testing.T, page *Page, code string) string {
	t.Helper()
	ctx := within(t, 40*time.Second) // As long as the page may take to come back elsewhere.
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
	// Its one button fills the page. On Android the page is found by its title: at times uiautomator
	// reads nothing inside a web view.
	tap(t, pageShown)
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

const chat = "https://" + chatHost + "/"

// goesTo leaves whatever page is there for the address.
func goesTo(t *testing.T, address string) {
	t.Helper()
	leave(t, pageOf(t, "https://"), "location.href = '"+address+"'")
}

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
	find(t, pageShown)
	return page
}

func byApp(host string) func(Request) bool {
	return func(r Request) bool { return r.App && strings.HasSuffix(r.Host, host) }
}

func byBrowser(host, path string) func(Request) bool {
	return func(r Request) bool { return !r.App && r.Host == host && r.Path == path }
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

func stillSignedIn(t *testing.T) {
	t.Helper()
	if got := network.SignIns.Load(); got != asked {
		t.Errorf("%d sign-ins of the node, want %d", got, asked)
	}
}
