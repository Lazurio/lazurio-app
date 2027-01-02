package testnet

import (
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	serviceHost   = "service.example"
	launchpad     = "https://" + appsHost
	appReturnPath = "/api/integrations/app-return"
	serviceReturn = "/api/oauth/callback"
	gatewayCookie = "gateway"
)

// Integrations plays the Launchpad's side of a sign-in to an Integration that the app carries
// (LazurioPlatform, src/launchpad/app-return.ts), and the service the person signs in to. It holds the
// app to the contract.
type Integrations struct {
	mu     sync.Mutex
	thinks time.Duration // how long the person takes at the service
	// What the service does then: "" answers with a code, "refuses" with an error, "stays" not at all.
	service string

	gateway  string // the session of the page, which only its web view has
	handles  int
	asked    []IntegrationRequest
	states   map[string]string // the handle of each state at the service
	problems []string
}

// IntegrationRequest is what the Environment was asked for a sign-in, and by which Organization's network.
type IntegrationRequest struct {
	Route, Session, Network string
	// A page asked it, not the app itself.
	ByPage bool
	Answer map[string]string
}

func newIntegrations() *Integrations {
	return &Integrations{gateway: random(), states: map[string]string{}}
}

// Handle gives a page of the Launchpad at the origin a new sign-in and the address that hands it over.
func (i *Integrations) Handle(origin string) (session, address string) {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.handles++
	session = fmt.Sprintf("%032x", i.handles)
	return session, origin + appReturnPath + "?session=" + session
}

// Change changes what the service does from now on.
func (i *Integrations) Change(change func(*Integrations)) {
	i.mu.Lock()
	defer i.mu.Unlock()
	change(i)
}

// Asked lists what the Environment was asked for the sign-in, in order.
func (i *Integrations) Asked(session string) []IntegrationRequest {
	i.mu.Lock()
	defer i.mu.Unlock()
	return slices.DeleteFunc(slices.Clone(i.asked), func(r IntegrationRequest) bool { return r.Session != session })
}

// Secrets are the states the service gave out. Its codes begin with codeSign.
func (i *Integrations) Secrets() []string {
	i.mu.Lock()
	defer i.mu.Unlock()
	return append(slices.Collect(maps.Keys(i.states)), codeSign)
}

const codeSign = "service-code-"

func (i *Integrations) problem(format string, values ...any) {
	i.problems = append(i.problems, fmt.Sprintf(format, values...))
}

var (
	returnForm = regexp.MustCompile(`^http://localhost:\d+` + serviceReturn + `$`)
	handleForm = regexp.MustCompile(`^[0-9a-f]{32}$`)
)

// serve answers the addresses of such a sign-in and tells whether this was one.
func (i *Integrations) serve(w http.ResponseWriter, r *http.Request) bool {
	i.mu.Lock()
	defer i.mu.Unlock()
	switch {
	case r.Host == serviceHost && r.URL.Path == "/authorize":
		i.authorize(w, r.URL.Query())
		return true
	case r.Host != appsHost && r.Host != secondApps:
		return false
	case strings.HasPrefix(r.URL.Path, "/integrations"):
		// The real gateway's cookie lasts 168 hours too (oauth2-proxy's default, which Machines keeps),
		// so a web view still has it after the app ended.
		http.SetCookie(w, &http.Cookie{
			MaxAge: 7 * 24 * 3600,
			Name:   gatewayCookie, Value: i.gateway + "-" + r.Host, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode,
		})
		return false // The page itself is the same as everywhere.
	case r.Method == http.MethodGet && r.URL.Path == appReturnPath:
		// No app took it over, so the sign-in goes on as in any browser.
		i.asked = append(i.asked, IntegrationRequest{
			Route: "GET", Session: r.URL.Query().Get("session"), Network: networkOf(r), ByPage: fromApp(r),
		})
		http.Redirect(w, r, "https://"+serviceHost+"/authorize?ordinary=1", http.StatusSeeOther)
		return true
	case r.Method != http.MethodPost || !strings.HasPrefix(r.URL.Path, "/api/integrations/"):
		return false
	}

	var body struct {
		Session string            `json:"session"`
		Port    int               `json:"port"`
		Subject string            `json:"subject"`
		Answer  map[string]string `json:"answer"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		i.problem("%s: %v", r.URL.Path, err)
	}
	route := strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, "/api/integrations/"), "app-return/")
	i.asked = append(i.asked, IntegrationRequest{
		Route: route, Session: body.Session, Network: networkOf(r), ByPage: fromApp(r), Answer: body.Answer,
	})
	cookie, err := r.Cookie(gatewayCookie)
	if err != nil || cookie.Value != i.gateway+"-"+r.Host || r.Header.Get("Origin") != "https://"+r.Host ||
		r.Header.Get("Sec-Fetch-Site") != "same-origin" || !handleForm.MatchString(body.Session) {
		i.problem("the Launchpad refuses %s of %q from %q (%v)", route, body.Session, r.Header.Get("Origin"), err)
		http.Error(w, "no session", http.StatusForbidden)
		return true
	}
	w.Header().Set("Content-Type", "application/json")
	switch route {
	case "start":
		if !strings.HasPrefix(body.Subject, authAddress+"/") || body.Port < 1024 {
			i.problem("the app starts with %q on port %d", body.Subject, body.Port)
		}
		state := random()
		i.states[state] = body.Session
		back := fmt.Sprintf("http://localhost:%d%s", body.Port, serviceReturn)
		_ = json.NewEncoder(w).Encode(map[string]string{
			"url": "https://" + serviceHost + "/authorize?" + url.Values{
				"client_id": {"lazurio"}, "redirect_uri": {back}, "state": {state}, "response_type": {"code"},
			}.Encode(), "state": state,
		})
	case "finish":
		if i.states[body.Answer["state"]] != body.Session {
			i.problem("an answer with the state of another sign-in")
		}
		_, _ = fmt.Fprint(w, `{"kind":"connected"}`)
	default:
		_, _ = fmt.Fprint(w, `{"kind":"cancelled"}`)
	}
	return true
}

// authorize is the service's page, where the person agrees or not after a while.
func (i *Integrations) authorize(w http.ResponseWriter, asked url.Values) {
	back, state := asked.Get("redirect_uri"), asked.Get("state")
	goOn := ""
	if returnForm.MatchString(back) && i.service != "stays" {
		answer := url.Values{"state": {state}, "code": {codeSign + random()}}
		if i.service == "refuses" {
			answer = url.Values{"state": {state}, "error": {"access_denied"}, "error_description": {"The person said no"}}
		}
		to, _ := json.Marshal(back + "?" + answer.Encode())
		goOn = fmt.Sprintf("<script>setTimeout(() => { location.href = %s }, %d)</script>", to, i.thinks.Milliseconds())
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = fmt.Fprintf(w, `<!doctype html><meta name="viewport" content="width=device-width"><title>The service</title>
<p>The service asks the person</p>%s`, goOn)
}
