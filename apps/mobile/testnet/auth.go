package testnet

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	authRealm     = "/realms/workspace"
	authAddress   = "https://" + authHost + authRealm
	authorization = authRealm + "/protocol/openid-connect/auth"
	handOverScope = "lazurio-session-handover"
	listScope     = "lazurio-network-directory"
	authCookie    = "KEYCLOAK_IDENTITY"
	// attemptCookie ties a sign-in to the browser it began in, at Lazurio Auth and at GitHub.
	attemptCookie = "attempt"
	stateCookie   = "oauth2_state"
)

// The ways a sign-in's form leads, each through pages that submit themselves as soon as a browser
// shows them. The app's own web view gets page.html instead, and there the test acts.
const (
	throughGitHub = "github"
	throughGoogle = "google" // GitHub, Google and back by redirects
	throughApple  = "apple"  // GitHub, Apple and back by a POST from Apple's page to GitHub
	atAuthItself  = "auth"   // a form of Lazurio Auth's own, with no other site
)

// Auth plays Lazurio Auth, the providers behind it and the sign-in of the test Environment's pages.
// It holds the app to the contract of the hand-over (Lazurio Auth, docs/session-handover.md).
type Auth struct {
	mu      sync.Mutex
	offers  bool          // names the scopes of the hand-over and of the networks
	person  string        // who signs in at the next form
	through string        // where that form leads
	thinks  time.Duration // how long the person takes at GitHub's form
	deaf    bool          // does not take the cookies it handed over
	// The value of the switch that lets the app register its device, "" without it.
	registers string
	// Does not answer which networks the person is in, or not at all.
	listless, away bool
	// The zones of each person's Organizations; who is missing here has the first one's.
	networksOf map[string][]string

	sessions  map[string]string // the person of each living session
	attempts  map[string]url.Values
	codes     map[string]grant
	forms     []form
	handOvers int
	pages     []string // who signed in to the Environment's pages
	problems  []string
}

// form is a form of the sign-in somebody was shown, at Lazurio Auth or at GitHub.
type form struct {
	App bool
	// What the browser says about passkeys: "none", "api" or "device".
	Passkeys string
}

type grant struct {
	session string
	asked   url.Values
}

func newAuth() *Auth {
	return &Auth{
		offers: true, person: "first", registers: "true", networksOf: map[string][]string{}, through: throughGitHub,
		sessions: map[string]string{}, attempts: map[string]url.Values{}, codes: map[string]grant{},
	}
}

// Change changes what Auth does from now on.
func (a *Auth) Change(change func(*Auth)) {
	a.mu.Lock()
	defer a.mu.Unlock()
	change(a)
}

// EndSessions signs everybody out, in the app as well as in the browser.
func (a *Auth) EndSessions() { a.Change(func(a *Auth) { clear(a.sessions) }) }

func (a *Auth) problem(format string, values ...any) {
	a.problems = append(a.problems, fmt.Sprintf(format, values...))
}

// registered are the returns each client may ask for, as the real ones are registered.
var registered = map[string]*regexp.Regexp{
	"lazurio-app": regexp.MustCompile(`^http://127\.0\.0\.1:\d+/callback(/.*)?$`),
	"environment": regexp.MustCompile(`^https://` + regexp.QuoteMeta(envHost) + `/oauth2/callback$`),
	"headscale":   regexp.MustCompile(`^https://headscale\.(exampleorganization|secondorganization)\.lazurio\.io/oidc/callback$`),
}

// signInAt is where a site sends the person to ask Lazurio Auth who they are.
func signInAt(client, back, state string) string {
	return "https://" + authHost + authorization + "?" + url.Values{
		"client_id": {client}, "redirect_uri": {back}, "state": {state}, "response_type": {"code"}, "scope": {"openid"},
	}.Encode()
}

// serve answers the addresses of a sign-in and tells whether this was one.
func (a *Auth) serve(w http.ResponseWriter, r *http.Request) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	attempt := r.URL.Query().Get("state")
	to := func(address string) { http.Redirect(w, r, address, http.StatusFound) }
	inAuth := strings.TrimPrefix(r.URL.Path, authRealm)
	switch {
	case r.Host == envHost && r.URL.Path == "/oauth2/start":
		state := random()
		http.SetCookie(w, &http.Cookie{Name: stateCookie, Value: state, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode})
		to(signInAt("environment", "https://"+envHost+"/oauth2/callback", state))

	case r.Host == authHost && a.away:
		http.Error(w, "away", http.StatusServiceUnavailable)
	case r.Host == authHost && inAuth == "/.well-known/openid-configuration":
		scopes := []string{"openid"}
		if a.offers {
			scopes = append(scopes, handOverScope, listScope)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"scopes_supported": scopes})
	case r.Host == authHost && r.URL.Path == authorization:
		a.authorize(w, r)
	case r.Host == authHost && inAuth == "/protocol/openid-connect/token":
		a.token(w, r)
	case r.Host == authHost && inAuth == "/lazurio-session-handover/session":
		a.handOver(w, r)
	case r.Host == authHost && inAuth == "/lazurio-network-directory/networks":
		a.networks(w, r)
	case r.Host == authHost && inAuth == "/broker/github/login":
		to("https://" + gitHubHost + "/login/oauth/authorize?state=" + attempt)
	case r.Host == authHost && (inAuth == "/broker/github/endpoint" || inAuth == "/login-actions/authenticate"):
		a.signedIn(w, r, attempt)

	case r.Host == gitHubHost && r.URL.Path == "/login/oauth/authorize":
		setAttempt(w, attempt)
		action := "/session"
		if a.through == throughGoogle || a.through == throughApple {
			action = "/sessions/social/" + a.through + "/initiate"
		}
		a.showForm(w, r, action+"?state="+attempt, a.thinks)
	case r.Host == gitHubHost && r.URL.Path == "/sessions/social/google/initiate":
		to("https://" + googleHost + "/o/oauth2/auth?state=" + attempt)
	case r.Host == gitHubHost && r.URL.Path == "/sessions/social/apple/initiate":
		to("https://" + appleHost + "/auth/authorize?response_mode=form_post&state=" + attempt)
	case r.Host == googleHost && r.URL.Path == "/o/oauth2/auth":
		a.showForm(w, r, "/signin/done?state="+attempt, 0)
	case r.Host == googleHost && r.URL.Path == "/signin/done":
		to("https://" + gitHubHost + "/login/google/callback?state=" + attempt)
	case r.Host == appleHost && r.URL.Path == "/auth/authorize":
		a.showForm(w, r, "https://"+gitHubHost+"/login/apple/callback?state="+attempt, 0)
	case r.Host == gitHubHost && slices.Contains([]string{"/session", "/login/google/callback", "/login/apple/callback"}, r.URL.Path):
		if cookie, err := r.Cookie(attemptCookie); err != nil || cookie.Value != attempt {
			a.problem("GitHub does not know the browser that comes back to %s", r.URL.Path)
		}
		to(authAddress + "/broker/github/endpoint?state=" + attempt)
	case r.URL.Path == "/form-seen":
		a.forms = append(a.forms, form{Passkeys: r.URL.Query().Get("passkeys")})
	default:
		return false
	}
	return true
}

func fromApp(r *http.Request) bool { return strings.Contains(r.UserAgent(), "LazurioApp/") }

func random() string {
	value := make([]byte, 16)
	_, _ = rand.Read(value)
	return base64.RawURLEncoding.EncodeToString(value)
}

func setAttempt(w http.ResponseWriter, attempt string) {
	http.SetCookie(w, &http.Cookie{
		Name: attemptCookie, Value: attempt, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteNoneMode,
	})
}

// showForm shows a browser a form that submits itself, after it told what it knows of passkeys. The
// app gets the test's page.
func (a *Auth) showForm(w http.ResponseWriter, r *http.Request, action string, after time.Duration) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	if fromApp(r) {
		a.forms = append(a.forms, form{App: true})
		_, _ = w.Write(pageHTML)
		return
	}
	_, _ = fmt.Fprintf(w, `<!doctype html>
<meta name="viewport" content="width=device-width">
<title>Sign-in</title>
<form method="POST" action="%s"><input name="code" value="1"><button>The form of a sign-in</button></form>
<script>
(async () => {
  let passkeys = 'none';
  if (typeof PublicKeyCredential !== 'undefined') {
    const late = new Promise((done) => setTimeout(done, 2000, false));
    const device = PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(() => false);
    passkeys = await Promise.race([device, late]) ? 'device' : 'api';
  }
  await fetch('/form-seen?passkeys=' + passkeys, {method: 'POST'});
  setTimeout(() => document.forms[0].submit(), %d);
})();
</script>
`, html.EscapeString(action), after.Milliseconds())
}

func (a *Auth) authorize(w http.ResponseWriter, r *http.Request) {
	asked := r.URL.Query()
	back := registered[asked.Get("client_id")]
	if back == nil || !back.MatchString(asked.Get("redirect_uri")) {
		a.problem("client %q asks to return to %q", asked.Get("client_id"), asked.Get("redirect_uri"))
		http.Error(w, "Invalid parameter: redirect_uri", http.StatusBadRequest)
		return
	}
	for scope := range strings.FieldsSeq(asked.Get("scope")) {
		if scope != "openid" && ((scope != handOverScope && scope != listScope) || !a.offers) {
			http.Redirect(w, r, returnOf(asked, url.Values{"error": {"invalid_scope"}}), http.StatusFound)
			return
		}
	}
	if cookie, err := r.Cookie(authCookie); err == nil && a.sessions[cookie.Value] != "" && (!a.deaf || !fromApp(r)) {
		a.grant(w, r, cookie.Value, asked)
		return
	}
	attempt := random()
	a.attempts[attempt] = asked
	setAttempt(w, attempt)
	if a.through == atAuthItself {
		a.showForm(w, r, authRealm+"/login-actions/authenticate?state="+attempt, 0)
		return
	}
	http.Redirect(w, r, authRealm+"/broker/github/login?state="+attempt, http.StatusFound)
}

func returnOf(asked, with url.Values) string {
	with.Set("state", asked.Get("state"))
	with.Set("iss", authAddress)
	return asked.Get("redirect_uri") + "?" + with.Encode()
}

func (a *Auth) grant(w http.ResponseWriter, r *http.Request, session string, asked url.Values) {
	code := random()
	a.codes[code] = grant{session, asked}
	http.Redirect(w, r, returnOf(asked, url.Values{"code": {code}}), http.StatusFound)
}

// signedIn takes the person back from a form.
func (a *Auth) signedIn(w http.ResponseWriter, r *http.Request, attempt string) {
	asked, known := a.attempts[attempt]
	if cookie, err := r.Cookie(attemptCookie); err != nil || cookie.Value != attempt || !known {
		a.problem("Lazurio Auth does not know the browser that comes back")
		http.Error(w, "Restart login", http.StatusBadRequest)
		return
	}
	delete(a.attempts, attempt)
	session := random()
	a.sessions[session] = a.person
	http.SetCookie(w, &http.Cookie{
		Name: authCookie, Value: session, Path: authRealm + "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteNoneMode,
	})
	a.grant(w, r, session, asked)
}

// page signs the Environment's page in with the code it came back with.
func (a *Auth) page(r *http.Request) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	given := a.codes[r.URL.Query().Get("code")]
	delete(a.codes, r.URL.Query().Get("code"))
	state, err := r.Cookie(stateCookie)
	if err != nil || state.Value != r.URL.Query().Get("state") || a.sessions[given.session] == "" {
		a.problem("the Environment does not take the return of its sign-in")
		return false
	}
	a.pages = append(a.pages, a.sessions[given.session])
	return true
}

func (a *Auth) token(w http.ResponseWriter, r *http.Request) {
	refuse := func(why string) {
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": why})
	}
	switch r.PostFormValue("grant_type") {
	case "authorization_code":
		given, known := a.codes[r.PostFormValue("code")]
		delete(a.codes, r.PostFormValue("code"))
		sum := sha256.Sum256([]byte(r.PostFormValue("code_verifier")))
		if !known || given.asked.Get("redirect_uri") != r.PostFormValue("redirect_uri") ||
			given.asked.Get("client_id") != r.PostFormValue("client_id") ||
			given.asked.Get("code_challenge") != base64.RawURLEncoding.EncodeToString(sum[:]) {
			a.problem("the app's code is refused")
			refuse("invalid_grant")
			return
		}
		claims, _ := json.Marshal(map[string]any{
			"iss": authAddress, "aud": "lazurio-app", "azp": "lazurio-app", "sub": a.sessions[given.session],
			"nonce": given.asked.Get("nonce"), "exp": time.Now().Add(time.Minute).Unix(),
		})
		_ = json.NewEncoder(w).Encode(map[string]string{
			"access_token": "wide", "refresh_token": refreshOf(given.session, a.sessions[given.session]),
			"id_token": "e30." + base64.RawURLEncoding.EncodeToString(claims) + ".c2ln",
		})
	case "refresh_token":
		session := sessionOf(r.PostFormValue("refresh_token"))
		access := map[string]string{handOverScope: "narrow-", listScope: "list-"}[r.PostFormValue("scope")]
		switch {
		case access == "" || !a.offers:
			refuse("invalid_scope")
		case a.sessions[session] == "":
			refuse("invalid_grant")
		default:
			_ = json.NewEncoder(w).Encode(map[string]string{"access_token": access + session, "refresh_token": refreshOf(session, a.sessions[session])})
		}
	default:
		refuse("unsupported_grant_type")
	}
}

// refreshOf makes a refresh token that names its person, as Keycloak's do.
func refreshOf(session, person string) string {
	claims, _ := json.Marshal(map[string]string{"sub": person, "sid": session})
	return "e30." + base64.RawURLEncoding.EncodeToString(claims) + ".c2ln"
}

func sessionOf(refresh string) string {
	var claims struct {
		Session string `json:"sid"`
	}
	if parts := strings.Split(refresh, "."); len(parts) == 3 {
		if data, err := base64.RawURLEncoding.DecodeString(parts[1]); err == nil {
			_ = json.Unmarshal(data, &claims)
		}
	}
	return claims.Session
}

func (a *Auth) handOver(w http.ResponseWriter, r *http.Request) {
	session, narrow := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer narrow-")
	body, _ := io.ReadAll(r.Body)
	if r.Method != http.MethodPost || r.URL.RawQuery != "" || len(body) > 0 || r.Header.Get("Origin") != "" || !narrow {
		a.problem("the hand-over breaks its contract: %s %s, %d bytes", r.Method, r.URL.RequestURI(), len(body))
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if a.sessions[session] == "" {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	a.handOvers++
	w.Header().Add("Set-Cookie", authCookie+"="+session+"; Path="+authRealm+"/; Secure; HttpOnly; SameSite=None")
	w.WriteHeader(http.StatusNoContent)
}

// again lets a handler read a body that was read already.
func again(r *http.Request, body []byte) { r.Body = io.NopCloser(bytes.NewReader(body)) }
