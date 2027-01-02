package testnet

import (
	"strings"
	"testing"
	"time"
)

// The person's one sign-in (docs/adr/0010, point 5), on both phones. Its forms are only in the
// system's window, and what is signed in is the app's client, the node and the pages.

// signs is what Lazurio Auth saw so far.
type signs struct {
	inApp, inWindow, handOvers, pages int
}

func signsSoFar() (seen signs) {
	network.Sites.Auth.Change(func(a *Auth) {
		for _, form := range a.forms {
			if form.App {
				seen.inApp++
			} else {
				seen.inWindow++
			}
		}
		seen.handOvers, seen.pages = a.handOvers, len(a.pages)
	})
	return seen
}

// auth sets Lazurio Auth up for a test and checks at its end that nothing broke its rules.
func auth(t *testing.T, change func(*Auth)) {
	t.Helper()
	network.Sites.Auth.Change(change)
	t.Cleanup(func() {
		network.Sites.Auth.Change(func(a *Auth) {
			for _, problem := range a.problems {
				t.Error(problem)
			}
			a.problems, a.offers, a.deaf, a.through, a.thinks, a.registers = nil, true, false, throughGitHub, 0, "true"
			a.listless, a.away = false, false
			clear(a.networksOf)
		})
	})
}

// toPrivate sends the page to an address that needs a session of the Environment, which has none.
func toPrivate(t *testing.T) {
	t.Helper()
	page := inChat(t)
	network.Sites.EndSession()
	leave(t, page, "location.href = '/private'")
}

// toPrivateSignedOut does the same once Lazurio Auth ended every session. The app may hear of that before
// the page does, when it reads the networks.
func toPrivateSignedOut(t *testing.T) {
	t.Helper()
	page := inChat(t)
	network.Sites.EndSession()
	network.Sites.Auth.EndSessions()
	leave(t, page, "location.href = '/private'")
}

// privatePage opens such a page with the session of the app, without a word from the person.
func privatePage(t *testing.T) *Page {
	t.Helper()
	before := signsSoFar()
	toPrivate(t)
	page := pageOf(t, chatPrivate)
	find(t, pageShown)
	after := signsSoFar()
	if after.inApp != before.inApp || after.inWindow != before.inWindow || after.handOvers != before.handOvers+1 {
		t.Errorf("a page signs in by %+v, before it %+v", after, before)
	}
	return page
}

// signsInAgain has the person sign in from the app's screen, which a page waits behind.
func signsInAgain(t *testing.T) {
	t.Helper()
	find(t, "Sign in to Lazurio")
	openSignIn(t)
}

func TestSignInOnce(t *testing.T) {
	auth(t, func(*Auth) {})
	signedIn(t)
	privatePage(t)
	if seen := signsSoFar(); seen.inApp != 0 || seen.inWindow != 1 {
		t.Errorf("the person saw forms: %+v", seen)
	}
	stillSignedIn(t)
	network.Sites.Auth.Change(func(a *Auth) {
		// A web view of the app would say "none" on Android: passkeys work only in a real browser.
		t.Logf("passkeys in the window: %s", a.forms[0].Passkeys)
		if a.forms[0].Passkeys == "none" {
			t.Error("the window knows no passkeys")
		}
	})
}

// The app starts at the private page it was left on and signs it in by itself, although the
// Environment's own session ended meanwhile.
func TestSignInOutlivesTheApp(t *testing.T) {
	auth(t, func(*Auth) {})
	privatePage(t)
	endApp(t)
	network.Sites.EndSession()
	before := signsSoFar()
	startsAt(t, chatHost)
	pageOf(t, chatPrivate)
	if after := signsSoFar(); after.inApp != before.inApp || after.inWindow != before.inWindow || after.handOvers != before.handOvers+1 {
		t.Errorf("the page signs in by %+v, before it %+v", after, before)
	}
	stillSignedIn(t)
}

// GitHub hands the person over to Google or Apple. Google comes back by redirects, Apple by a POST of
// its own page, and one more way is a form of Lazurio Auth itself.
func TestSignInThroughOtherSites(t *testing.T) {
	for through, host := range map[string]string{throughGoogle: googleHost, throughApple: appleHost, atAuthItself: ""} {
		t.Run(through, func(t *testing.T) {
			auth(t, func(a *Auth) { a.through = through })
			signedIn(t)
			before := signsSoFar()
			seen := len(network.Sites.Seen(func(r Request) bool { return !r.App && r.Host == host }))
			toPrivateSignedOut(t)
			signsInAgain(t)
			pageOf(t, chatPrivate)
			find(t, pageShown)
			after := signsSoFar()
			if after.inApp != before.inApp || after.inWindow == before.inWindow {
				t.Errorf("the forms were not only in the window: %+v, before %+v", after, before)
			}
			if host != "" && len(network.Sites.Seen(func(r Request) bool { return !r.App && r.Host == host })) == seen {
				t.Errorf("the sign-in did not lead through %s", host)
			}
			if inApp := network.Sites.Seen(func(r Request) bool { return r.App && r.Host == host }); len(inApp) > 0 {
				t.Errorf("the app itself asked %s: %+v", host, inApp)
			}
		})
	}
	stillSignedIn(t)
}

// A session handed over that Lazurio Auth then does not take leads to the window, not to a form in the
// page.
func TestSignInThatAPageDoesNotGet(t *testing.T) {
	auth(t, func(a *Auth) { a.deaf, a.through = true, atAuthItself })
	before := signsSoFar()
	toPrivate(t)
	find(t, "Sign in to Lazurio")
	network.Sites.Auth.Change(func(a *Auth) { a.deaf = false })
	openSignIn(t)
	pageOf(t, chatPrivate)
	find(t, pageShown)
	if now := signsSoFar(); now.pages != before.pages+1 {
		t.Errorf("the page signed in %d times", now.pages-before.pages)
	}
}

func TestSignInWithAnotherAccount(t *testing.T) {
	auth(t, func(*Auth) {})
	page := privatePage(t)
	const look = `
		const databases = await indexedDB.databases();
		return [localStorage.length, document.cookie, databases.length, (await caches.keys()).length].join();`
	runIn(t, page, `
		localStorage.setItem('of', 'the first'); document.cookie = 'of=the-first; max-age=99999';
		await caches.open('of the first');
		await new Promise((done) => { indexedDB.open('of the first').onsuccess = done });`)
	if left := runIn(t, page, look); left != "1,of=the-first,1,1" {
		t.Fatalf("the first account keeps %q", left)
	}

	network.Sites.Auth.Change(func(a *Auth) { a.person = "second" })
	toPrivateSignedOut(t)
	asked++ // Another account's device is another device.
	joined := network.SignIns.Load()
	signsInAgain(t)
	// An app that ends before its device joined asks for a tap at the next start.
	joins(t, joined)
	// The page of the account before does not come back, nor at the next start: the app begins at its
	// Overview.
	pageOf(t, "https://"+overviewHost+"/")
	find(t, pageShown)
	endApp(t)
	startsAt(t, overviewHost)
	page = inChat(t)
	if left := runIn(t, page, look); left != "0,,0,0" {
		t.Errorf("of the first account stays %q", left)
	}
	privatePage(t)
	network.Sites.Auth.Change(func(a *Auth) {
		if last := a.pages[len(a.pages)-1]; last != "second" {
			t.Errorf("the page belongs to %q", last)
		}
	})
	stillSignedIn(t)
}

// Where Lazurio Auth offers no hand-over the pages sign in with forms of their own, as before it. The
// app says what it refuses inside such a sign-in, and nothing of it stays in the history.
func TestSignInWithoutTheHandOver(t *testing.T) {
	const gitHub = "https://" + gitHubHost
	sites := network.Sites
	auth(t, func(*Auth) {})
	page := inChat(t)
	before := len(sites.Seen(byApp(gitHubHost)))
	opened := len(sites.Seen(byBrowser(gitHubHost, "/login")))
	leave(t, page, "location.href = '"+gitHub+"/login'")
	eventually(t, 40*time.Second, "GitHub without a sign-in in the browser", func() bool {
		return len(sites.Seen(byBrowser(gitHubHost, "/login"))) > opened
	})
	front(t)
	if seen := sites.Seen(byApp(gitHubHost)); len(seen) > before {
		t.Errorf("GitHub opened in the app without a sign-in: %+v", seen[before:])
	}

	sites.Auth.Change(func(a *Auth) { a.offers = false })
	// The web view still holds a session handed over before.
	sites.Auth.EndSessions()
	toPrivate(t)
	page = pageOf(t, gitHub+"/login/oauth/authorize")
	find(t, "Signing in at "+gitHubHost)
	nothingLeavesGitHub(t, page)
	leave(t, page, "location.href = 'https://"+googleHost+"/o/oauth2/auth'")
	find(t, "Signing in through "+googleHost)
	if seen := sites.Seen(byApp(googleHost)); len(seen) > 0 {
		t.Errorf("the app asked Google: %+v", seen)
	}
	tap(t, "Back to GitHub")
	leave(t, page, `const f = document.createElement('form'); f.method = 'POST'; f.action = '/session' + location.search;
		document.body.append(f); f.submit();`)
	pageOf(t, chatPrivate)
	find(t, pageShown)
	goBack(t)
	pageOf(t, "https://"+overviewHost+"/")
	find(t, pageShown)
	for _, page := range sites.addresses() {
		if strings.HasPrefix(page, gitHub) {
			t.Error("the way back led into the sign-in")
		}
	}

	// Once it is offered again, the next page asks for the one sign-in. The app cannot tell whose the
	// pages were, so they start empty.
	page = inChat(t)
	sites.EndSession()
	sites.Auth.Change(func(a *Auth) { a.offers = true })
	leave(t, page, "location.href = '/private'")
	signsInAgain(t)
	pageOf(t, "https://"+overviewHost+"/")
	find(t, pageShown)
	privatePage(t)
}
