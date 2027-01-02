package testnet

import (
	"net/url"
	"strings"
	"testing"
	"time"
)

// A sign-in to an Integration in the system's window comes back into the app, on both phones. The rules
// are in packages/shared/integrations/sign-in-cases.json; here the whole app goes the way.

// service sets the service up for a test and checks at its end that the app kept the contract.
func service(t *testing.T, does string, thinks time.Duration) {
	t.Helper()
	network.Sites.Integrations.Change(func(i *Integrations) { i.service, i.thinks = does, thinks })
	t.Cleanup(func() {
		network.Sites.Integrations.Change(func(i *Integrations) {
			for _, problem := range i.problems {
				t.Error(problem)
			}
			i.problems, i.service, i.thinks = nil, "", 0
		})
	})
}

// onIntegrations leaves the app in front with a fresh page of the Launchpad's Integrations.
func onIntegrations(t *testing.T) *Page {
	t.Helper()
	page := inChat(t)
	visits++
	address := launchpad + "/integrations/app/clickup?visit=" + strings.Repeat("i", visits)
	leave(t, page, "location.href = '"+address+"'")
	page = pageOf(t, address)
	find(t, pageShown)
	return page
}

// connects has the person tap Connect, and gives the handle once the service's page is in the window.
func connects(t *testing.T, page *Page) string {
	t.Helper()
	origin, _, _ := strings.Cut(page.Address, "/integrations")
	session, address := network.Sites.Integrations.Handle(origin)
	before := opened()
	tapped(t, page, "location.assign('"+address+"')")
	allowWindow(t)
	eventually(t, time.Minute, "the service in the system's window", func() bool {
		return opened() > before
	})
	return session
}

func byService(r Request) bool { return !r.App && r.Host == serviceHost }

// opened is how many times a browser asked the service.
func opened() int { return len(network.Sites.Seen(byService)) }

// goes waits until the Environment was asked for exactly this.
func goes(t *testing.T, session string, limit time.Duration, want ...string) []IntegrationRequest {
	t.Helper()
	var asked []IntegrationRequest
	routes := func() string {
		var all []string
		asked = network.Sites.Integrations.Asked(session)
		for _, one := range asked {
			all = append(all, one.Route)
		}
		return strings.Join(all, " ")
	}
	wanted := strings.Join(want, " ")
	for end := time.Now().Add(limit); routes() != wanted; time.Sleep(200 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("the Environment was asked for %q, want %q", routes(), wanted)
		}
	}
	return asked
}

// pageStays checks that the page is the very same one and that it saw nothing of the sign-in.
func pageStays(t *testing.T, page *Page, session string) {
	t.Helper()
	find(t, pageShown)
	if now := runIn(t, page, "return location.href"); now != page.Address {
		t.Errorf("the page is at %s", now)
	}
	for _, one := range network.Sites.Integrations.Asked(session) {
		if one.ByPage {
			t.Errorf("the page itself asked for %s", one.Route)
		}
	}
	if seen := network.Sites.Seen(func(r Request) bool { return r.App && r.Host == serviceHost }); len(seen) > 0 {
		t.Errorf("the app's pages asked the service: %+v", seen)
	}
}

func TestIntegrationComesBack(t *testing.T) {
	service(t, "", time.Second)
	page := onIntegrations(t)
	session := connects(t, page)
	asked := goes(t, session, time.Minute, "start", "finish")
	if answer := asked[1].Answer; !strings.HasPrefix(answer["code"], codeSign) || answer["error"] != "" {
		t.Errorf("the Environment gets %v", answer)
	}
	pageStays(t, page, session)
	phone.Picture(t.Context(), "integration-back")
	// Nothing of the service is on the disk of the app.
	for _, secret := range network.Sites.Integrations.Secrets() {
		if found := kept(t, secret); found != "" {
			t.Errorf("the app keeps %q in %s", secret, found)
		}
	}
	// The next one works as well.
	goes(t, connects(t, page), time.Minute, "start", "finish")
	pageStays(t, page, session)
}

// Buddy's window is a frame of the page, in a shadow root and without the right to take the page away. Who
// had it open connects a service all the same.
func TestIntegrationWithBuddyOpen(t *testing.T) {
	service(t, "", time.Second)
	page := onIntegrations(t)
	// It comes first in the page, or the tap on the page's button would go to the one inside it.
	runIn(t, page, `const host = document.createElement('div'); document.body.prepend(host);
		const f = document.createElement('iframe'); f.style = 'position:fixed;right:0;bottom:0;width:40px;height:40px';
		f.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox');
		const shown = new Promise((done) => { f.onload = done });
		f.src = '`+chat+`buddy'; host.attachShadow({mode: 'open'}).append(f); await shown;`)
	session := connects(t, page)
	goes(t, session, time.Minute, "start", "finish")
	pageStays(t, page, session)
}

func TestIntegrationRefusedByTheService(t *testing.T) {
	service(t, "refuses", time.Second)
	page := onIntegrations(t)
	session := connects(t, page)
	asked := goes(t, session, time.Minute, "start", "finish")
	if answer := asked[1].Answer; answer["error"] != "access_denied" || answer["code"] != "" {
		t.Errorf("the Environment gets %v", answer)
	}
	pageStays(t, page, session)
}

// A person who looks for a password or a code takes longer than the system lets an app run behind
// another one.
func TestIntegrationAfterALongSignIn(t *testing.T) {
	const thinks = 100 * time.Second
	service(t, "", thinks)
	page := onIntegrations(t)
	session := connects(t, page)
	elsewhere(t, 40*time.Second)
	goes(t, session, thinks+time.Minute, "start", "finish")
	pageStays(t, page, session)
}

func TestIntegrationWindowClosed(t *testing.T) {
	service(t, "stays", 0)
	page := onIntegrations(t)
	session := connects(t, page)
	closeWindow(t)
	goes(t, session, time.Minute, "start", "cancel")
	pageStays(t, page, session)
}

// The page is gone, so the window closes too: what came back would reach nobody.
func TestIntegrationPageLeft(t *testing.T) {
	service(t, "stays", 0)
	page := onIntegrations(t)
	session := connects(t, page)
	leave(t, page, "location.href = '/left'")
	goes(t, session, time.Minute, "start", "cancel")
	pageOf(t, launchpad+"/left")
	find(t, pageShown)
}

// The system ends the app while the person is at the service. The next start says so, and the
// Environment stops waiting.
func TestIntegrationAppEnded(t *testing.T) {
	service(t, "stays", 0)
	page := onIntegrations(t)
	session := connects(t, page)
	killApp(t)
	front(t)
	find(t, "The connection did not finish")
	phone.Picture(t.Context(), "integration-interrupted")
	goes(t, session, 2*time.Minute, "start", "cancel")
	tap(t, "OK")
	pageOf(t, page.Address)
	find(t, pageShown)
	// Said once.
	endApp(t)
	startsAt(t, appsHost)
}

// What the app does not take over goes on at the Environment, as in any browser.
func TestIntegrationNotTakenOver(t *testing.T) {
	ordinary := func(t *testing.T, session string, before int) {
		t.Helper()
		goes(t, session, time.Minute, "GET")
		eventually(t, time.Minute, "the service in the browser", func() bool { return opened() > before })
		time.Sleep(3 * time.Second)
		goes(t, session, time.Second, "GET")
		front(t)
	}
	t.Run("without a touch", func(t *testing.T) {
		service(t, "", 0)
		page := onIntegrations(t)
		session, address := network.Sites.Integrations.Handle(launchpad)
		before := opened()
		leave(t, page, "location.assign('"+address+"')")
		ordinary(t, session, before)
	})
	t.Run("from another host of the Environment", func(t *testing.T) {
		service(t, "", 0)
		page := inChat(t)
		session, address := network.Sites.Integrations.Handle(launchpad)
		before := opened()
		tapped(t, page, "location.assign('"+address+"')")
		ordinary(t, session, before)
	})
	t.Run("from a frame of another site", func(t *testing.T) {
		service(t, "", 0)
		page := onIntegrations(t)
		session, address := network.Sites.Integrations.Handle(launchpad)
		code := url.PathEscape("top.location.href = '" + address + "'")
		runIn(t, page, `const f = document.createElement('iframe'); f.style = 'position:fixed;inset:0;width:100%;height:100%;border:0';
			const shown = new Promise((done) => { f.onload = done });
			f.src = '`+chat+`framed#tapped=`+code+`'; document.body.append(f); await shown;`)
		before := opened()
		tap(t, pageShown)
		ordinary(t, session, before)
	})
}
