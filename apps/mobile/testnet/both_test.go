package testnet

import (
	"net/http"
	"regexp"
	"strings"
	"testing"
	"time"
)

// The scenarios both phones go through. What a phone does its own way is in its own files.

// What a page of Lazurio tries to open, and where it ends. The app itself must never ask the other
// site for anything.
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
		browser    bool // the phone's browser opens the address
	}{
		{name: "link", code: "location.href = '" + foreign + "/link'", browser: true},
		{name: "post", code: form("POST", foreign+"/post", ""), browser: true},
		{name: "redirect", code: "location.href = '/redirect'", browser: true},
		{name: "post302", code: form("POST", "/post302", ""), browser: true},
		{name: "post303", code: form("POST", "/post303", ""), browser: true},
		{name: "post307", code: form("POST", "/post307", ""), browser: true},
		{name: "post308", code: form("POST", "/post308", ""), browser: true},
		{name: "frame", code: "document.body.append(Object.assign(document.createElement('iframe'), {src: '" + foreign + "/frame'}))"},
		{name: "frame302", code: "document.body.append(Object.assign(document.createElement('iframe'), {src: '/frame302'}))"},
		{name: "framepost", code: "document.body.append(Object.assign(document.createElement('iframe'), {name: 'inside'}));" + form("POST", foreign+"/framepost", "inside")},
		{name: "window", code: "window.open('" + foreign + "/window')", tap: true, browser: true},
		{name: "windowpost", code: form("POST", foreign+"/windowpost", "_blank"), tap: true, browser: true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			c.browser = c.browser && !stays[c.name]
			if c.browser {
				browserReady(t)
			}
			page := inChat(t)
			opened := func() int { return len(network.Sites.Seen(byBrowser(foreignHost, "/"+c.name))) }
			before := opened()
			if c.tap {
				tapped(t, page, c.code)
			} else {
				leave(t, page, c.code)
			}
			if c.browser {
				eventually(t, time.Minute, "the address in the browser", func() bool {
					return opened() > before
				})
				front(t)
			} else {
				time.Sleep(3 * time.Second)
			}
			seen := network.Sites.Seen(func(r Request) bool {
				return byApp(foreignHost)(r) && strings.HasPrefix(r.Path, "/"+c.name) &&
					(len(r.Path) == len(c.name)+1 || r.Path[len(c.name)+1] == '?')
			})
			if len(seen) > 0 {
				t.Errorf("the app asked another site: %+v", seen)
			}
			if !c.browser && opened() > before {
				t.Error("the browser opened it")
			}
			find(t, pageShown)
			// The very same page, and nothing loads it again a moment later.
			time.Sleep(2 * time.Second)
			runIn(t, page, "return location.href")
			path := strings.TrimPrefix(page.Address, "https://"+chatHost)
			loads := network.Sites.Seen(func(r Request) bool { return byApp(chatHost)(r) && r.Path == path })
			if len(loads) != 1 {
				t.Errorf("the page was loaded %d times", len(loads))
			}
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
	find(t, pageShown)
}

// nothingLeavesGitHub tries on the sign-in's page what Android's web view does not tell the app of before
// the request has left: a form and a frame that a server sends on to another site.
func nothingLeavesGitHub(t *testing.T, page *Page) {
	t.Helper()
	const foreign = "https://" + foreignHost + "/from-github-"
	// Only the pages of a sign-in load in the app; GitHub's others open in the browser.
	const signIn = "/sessions/"
	form := func(action string) string {
		return `const f = document.createElement('form'); f.method = 'POST'; f.action = '` + action + `';
			f.innerHTML = '<input name="password" value="of-the-person">'; document.body.append(f); f.submit();`
	}
	frame := func(address string) string {
		return "document.body.append(Object.assign(document.createElement('iframe'), {src: '" + address + "'}))"
	}
	for name, status := range map[string]int{
		"form307": http.StatusTemporaryRedirect, "form308": http.StatusPermanentRedirect, "frame302": http.StatusFound,
	} {
		network.Sites.Redirect(gitHubHost+signIn+name, status, foreign+name)
	}
	// The tests of a whole run may come here more than once.
	arrived := func(name string) int {
		return len(network.Sites.Seen(func(r Request) bool { return byApp(gitHubHost)(r) && r.Path == signIn+name }))
	}
	before := map[string]int{"form307": arrived("form307"), "form308": arrived("form308")}
	for _, code := range []string{form(signIn + "form307"), form(signIn + "form308"), frame(signIn + "frame302"), frame(foreign + "frame")} {
		leave(t, page, code)
		if strings.Contains(code, "/form30") && !stays["post307"] {
			// Here the app hears of the redirect in time and says where the sign-in was to go.
			find(t, "Signing in through "+foreignHost)
			tap(t, "Back to GitHub")
			continue
		}
		time.Sleep(2 * time.Second)
	}
	if seen := network.Sites.Seen(func(r Request) bool {
		return byApp(foreignHost)(r) && strings.HasPrefix(r.Path, "/from-github-")
	}); len(seen) > 0 {
		t.Errorf("the app asked another site during the sign-in: %+v", seen)
	}
	// The forms did go to GitHub, so what stopped is its answer.
	for name, earlier := range before {
		if now := arrived(name); now != earlier+1 {
			t.Errorf("%s reached GitHub %d times", name, now-earlier)
		}
	}
	// The very page is still there, and the sign-in goes on.
	runIn(t, page, "return location.href")
	find(t, "Signing in at "+gitHubHost)
}

func TestAnEnvironmentThatDoesNotAnswer(t *testing.T) {
	page := inChat(t)
	leave(t, page, "location.href = 'https://"+downHost+"/'")
	began := time.Now()
	find(t, "The Environment does not answer yet")
	waited := time.Since(began)
	t.Logf("the app says so after %.1f s", waited.Seconds())
	if waited > 40*time.Second {
		t.Error("a person looks at nothing for too long")
	}
	tap(t, "Back to the Overview")
	pageOf(t, "https://"+overviewHost+"/")
	find(t, pageShown)
}

// startsAt opens the app, which was ended, and waits until it loaded a page of the site by itself.
func startsAt(t *testing.T, host string) {
	t.Helper()
	seen := len(network.Sites.Seen(byApp(host)))
	front(t)
	eventually(t, 40*time.Second, "the app starts at "+host, func() bool {
		return len(network.Sites.Seen(byApp(host))) > seen
	})
	find(t, pageShown)
}

// The page the person left the app on is no longer there. They get to the Overview, and the app does
// not begin at the lost page once more.
func TestStartWhereTheLastPageIsLost(t *testing.T) {
	inChat(t)
	endApp(t)
	leftOn(t, "https://"+downHost+"/")
	front(t)
	find(t, "The Environment does not answer yet")
	tap(t, "Back to the Overview")
	pageOf(t, "https://"+overviewHost+"/")
	find(t, pageShown)
	endApp(t)
	startsAt(t, overviewHost)
	stillSignedIn(t)
}

// The Organization takes the phone's access away: the last byte's time stays in the record, the app
// asks for a new sign-in by itself, and after it the same app works again.
func TestAccessTakenAwayAndGivenBack(t *testing.T) {
	inChat(t)
	before := network.SignIns.Load()
	network.ExpirePhone()
	asked++
	find(t, "Sign in to Lazurio")
	phone.Picture(t.Context(), "sign-in")
	report := result(t)
	if !regexp.MustCompile(`Poslední přijatý bajt z Prostředí: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}`).MatchString(report) {
		t.Errorf("no time of the last byte: %s", report)
	}
	if !strings.Contains(lastLine(report, "Uzel v síti"), "čeká na přihlášení") {
		t.Errorf("the node's state is not in the record: %s", report)
	}
	openSignIn(t)
	eventually(t, 2*time.Minute, "the new sign-in's page in the browser", func() bool {
		return network.SignIns.Load() == before+1
	})
	inChat(t)
}
