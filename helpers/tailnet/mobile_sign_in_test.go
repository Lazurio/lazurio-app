//go:build lazurio_mobile

package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fakeAuth plays Lazurio Auth for the app's client: one code, its tokens and the hand-over.
type fakeAuth struct {
	*httptest.Server
	t *testing.T

	mu        sync.Mutex
	offers    bool
	person    string
	alive     map[string]bool // refresh tokens
	challenge string
	nonce     string
	handOvers int
	answer    int // the hand-over's status
	slow      time.Duration
	lost      int // requests for a token that get no answer
}

func newFakeAuth(t *testing.T) *fakeAuth {
	t.Helper()
	a := &fakeAuth{t: t, offers: true, person: "first", alive: map[string]bool{}, answer: http.StatusNoContent}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/openid-configuration", a.discovery)
	mux.HandleFunc("POST /protocol/openid-connect/token", a.token)
	mux.HandleFunc("/lazurio-session-handover/session", a.session)
	mux.HandleFunc("GET /lazurio-network-directory/networks", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"schema": "lazurio.network-directory.v1", "networks": []}`)
	})
	a.Server = httptest.NewServer(mux)
	t.Cleanup(a.Close)
	return a
}

func (a *fakeAuth) set(change func()) {
	a.mu.Lock()
	defer a.mu.Unlock()
	change()
}

func (a *fakeAuth) discovery(w http.ResponseWriter, _ *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	scopes := []string{"openid"}
	if a.offers {
		scopes = append(scopes, handOverScope, directoryScope)
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"scopes_supported": scopes})
}

func (a *fakeAuth) token(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.lost > 0 {
		a.lost--
		panic(http.ErrAbortHandler)
	}
	refuse := func(problem string) {
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": problem})
	}
	if r.FormValue("client_id") != "lazurio-app" {
		a.t.Errorf("client %q", r.FormValue("client_id"))
	}
	switch r.FormValue("grant_type") {
	case "authorization_code":
		sum := sha256.Sum256([]byte(r.FormValue("code_verifier")))
		if r.FormValue("code") != "secret-code" || base64.RawURLEncoding.EncodeToString(sum[:]) != a.challenge {
			refuse("invalid_grant")
			return
		}
		refresh := "secret-refresh-" + a.person
		a.alive[refresh] = true
		claims, _ := json.Marshal(map[string]any{
			"iss": a.URL, "aud": authClientID, "azp": authClientID, "nonce": a.nonce, "sub": a.person,
			"exp": time.Now().Add(time.Minute).Unix(),
		})
		_ = json.NewEncoder(w).Encode(map[string]string{
			"access_token": "secret-wide", "refresh_token": refresh,
			"id_token": "e30." + base64.RawURLEncoding.EncodeToString(claims) + ".c2ln",
		})
	case "refresh_token":
		switch {
		case !a.offers:
			refuse("invalid_scope")
		case !a.alive[r.FormValue("refresh_token")]:
			refuse("invalid_grant")
		default:
			_ = json.NewEncoder(w).Encode(map[string]string{
				"access_token":  map[string]string{handOverScope: "secret-narrow", directoryScope: "secret-list"}[r.FormValue("scope")],
				"refresh_token": r.FormValue("refresh_token"),
			})
		}
	default:
		refuse("unsupported_grant_type")
	}
}

func (a *fakeAuth) session(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	slow := a.slow
	a.mu.Unlock()
	time.Sleep(slow)
	a.mu.Lock()
	defer a.mu.Unlock()
	a.handOvers++
	// The checks of Auth's contract that the app's request could fail (docs/session-handover.md).
	if r.Method != http.MethodPost || r.URL.RawQuery != "" || r.ContentLength != 0 || r.Header.Get("Origin") != "" ||
		r.Header.Get("Authorization") != "Bearer secret-narrow" {
		a.t.Errorf("the hand-over is %s %s with %v", r.Method, r.URL, r.Header)
	}
	if a.answer == http.StatusNoContent {
		w.Header().Add("Set-Cookie", "KEYCLOAK_IDENTITY=secret-identity; Path=/realms/workspace/; Secure; HttpOnly; SameSite=None")
		w.Header().Add("Set-Cookie", "KEYCLOAK_SESSION=secret-session; Path=/realms/workspace/; Secure; SameSite=None")
	}
	w.WriteHeader(a.answer)
}

// phoneSide is the app's side of a signIn behind a real proxy.
type phoneSide struct {
	*signIn
	t     *testing.T
	auth  *fakeAuth
	lines chan libraryEvent
	log   *testLog
	// How many times the app was told to close the window.
	closed atomic.Int64
}

func startSignIn(t *testing.T, auth *fakeAuth, directory string) *phoneSide {
	t.Helper()
	read, write := io.Pipe()
	log := &testLog{}
	logger := slog.New(slog.NewTextHandler(log, &slog.HandlerOptions{Level: slog.LevelDebug}))
	side := &phoneSide{signIn: newSignIn(directory, write, logger), t: t, auth: auth, log: log, lines: make(chan libraryEvent, 10)}
	side.issuer = auth.URL
	proxy := startPhoneProxy(t)
	side.port, proxy.signIn, proxy.proxy.server.Handler = proxy.proxy.Port(), side.signIn, proxy
	go func() {
		for lines := bufio.NewScanner(read); lines.Scan(); {
			var event libraryEvent
			if err := json.Unmarshal(lines.Bytes(), &event); err != nil {
				t.Errorf("%s: %v", lines.Bytes(), err)
			}
			if event.Close {
				side.closed.Add(1)
			} else if event.Networks == nil {
				side.lines <- event
			}
		}
	}()
	ctx, cancel := context.WithCancel(context.Background())
	side.networks.host = worldHost{newWorld(t)}
	ended := make(chan struct{})
	go func() {
		side.networks.follow(ctx)
		close(ended)
	}()
	side.networks.open(appKey, "lazurio-app-phone", "")
	side.ready()
	t.Cleanup(func() {
		cancel()
		<-ended
		_ = write.Close()
		if strings.Contains(log.String(), "secret-") {
			t.Errorf("the log holds a secret: %s", log)
		}
	})
	return side
}

// testLog is a log that some part of the library may still write to while the test reads it.
type testLog struct {
	mu   sync.Mutex
	text bytes.Buffer
}

func (l *testLog) Write(data []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.Write(data)
}

func (l *testLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.String()
}

// ready waits until the library opened what it keeps.
func (p *phoneSide) ready() {
	for done := false; !done; time.Sleep(time.Millisecond) {
		p.networks.mu.Lock()
		done = p.networks.opened
		p.networks.mu.Unlock()
	}
}

func (p *phoneSide) next() libraryEvent {
	p.t.Helper()
	select {
	case event := <-p.lines:
		return event
	case <-time.After(20 * time.Second):
		p.t.Fatal("the library says nothing")
		return libraryEvent{}
	}
}

// window opens the sign-in and gives the address of its return.
func (p *phoneSide) window() url.Values {
	p.t.Helper()
	p.start(p.t.Context())
	opened, err := url.Parse(p.next().Open)
	if err != nil || !strings.HasPrefix(opened.String(), p.auth.URL+"/protocol/openid-connect/auth?") {
		p.t.Fatalf("the window opens %s", opened)
	}
	asked := opened.Query()
	if asked.Get("scope") != "openid "+handOverScope+" "+directoryScope || asked.Get("code_challenge_method") != "S256" ||
		asked.Get("client_id") != authClientID {
		p.t.Fatalf("the sign-in asks for %v", asked)
	}
	p.auth.set(func() { p.auth.challenge, p.auth.nonce = asked.Get("code_challenge"), asked.Get("nonce") })
	return asked
}

func (p *phoneSide) comesBack(asked, with url.Values) *http.Response {
	p.t.Helper()
	response, err := (&http.Transport{DisableKeepAlives: true}).RoundTrip(
		httptest.NewRequest(http.MethodGet, asked.Get("redirect_uri")+"?"+with.Encode(), nil).WithContext(p.t.Context()))
	if err != nil {
		p.t.Fatal(err)
	}
	_ = response.Body.Close()
	return response
}

func (p *phoneSide) signsIn() *http.Response {
	p.t.Helper()
	asked := p.window()
	response := p.comesBack(asked, url.Values{"code": {"secret-code"}, "state": {asked.Get("state")}, "iss": {p.auth.URL}})
	if event := p.next(); !event.SignedIn {
		p.t.Fatalf("after the sign-in comes %+v", event)
	}
	return response
}

func (p *phoneSide) handsOver() libraryEvent {
	p.t.Helper()
	p.handOver(p.t.Context())
	return p.next()
}

func (p *phoneSide) emptiesPages() bool {
	_, err := os.Stat(filepath.Join(p.directory, emptyPagesFile))
	return err == nil
}

func TestOneSignInForTheNodeAndThePages(t *testing.T) {
	auth, folder := newFakeAuth(t), t.TempDir()
	app := startSignIn(t, auth, folder)
	if event := app.handsOver(); event.HandOver != "signIn" {
		t.Fatalf("before the sign-in a page gets %+v", event)
	}
	response := app.signsIn()
	if response.StatusCode != http.StatusOK || response.Header.Get("Location") != "" {
		t.Fatalf("the window goes on to %d %s", response.StatusCode, response.Header.Get("Location"))
	}
	event := app.handsOver()
	if app.closed.Load() != 1 {
		t.Errorf("the window was closed %d times", app.closed.Load())
	}
	if event.HandOver != "cookies" || len(event.Cookies) != 2 || !strings.HasPrefix(event.Cookies[0], "KEYCLOAK_IDENTITY=") {
		t.Fatalf("a page gets %+v", event)
	}
	if app.emptiesPages() {
		t.Error("the first sign-in empties the pages")
	}

	// The next start of the app needs no sign-in, and nothing readable lies in its folder.
	again := startSignIn(t, auth, folder)
	if event := again.handsOver(); event.HandOver != "cookies" {
		t.Fatalf("after a restart a page gets %+v", event)
	}
	sealed, err := os.ReadFile(filepath.Join(folder, signInDirectory, sealedStateFile)) //nolint:gosec // The test's own.
	if err != nil || bytes.Contains(sealed, []byte("secret-")) || bytes.Contains(sealed, []byte("refreshToken")) {
		t.Fatalf("the session is not sealed (%v)", err)
	}
}

func TestSignInOfAPageAloneEndsOnAPageOfTheApp(t *testing.T) {
	app := startSignIn(t, newFakeAuth(t), t.TempDir())
	if response := app.signsIn(); response.StatusCode != http.StatusOK || response.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("the return answers %d", response.StatusCode)
	}
}

func TestASignInBehindTheWindowWithoutANetworkIsFinishedLater(t *testing.T) {
	app := startSignIn(t, newFakeAuth(t), t.TempDir())
	app.auth.set(func() { app.auth.lost = 2 })
	// The app takes over once the person is back, so the node's address stays in it.
	if response := app.signsIn(); response.StatusCode != http.StatusOK || response.Header.Get("Location") != "" {
		t.Fatalf("the window goes on to %q", response.Header.Get("Location"))
	}
	if event := app.handsOver(); event.HandOver != "cookies" {
		t.Fatalf("a page gets %+v", event)
	}
}

func TestAReturnIsTakenOnceAndOnlyWithItsState(t *testing.T) {
	app := startSignIn(t, newFakeAuth(t), t.TempDir())
	asked := app.window()
	if response := app.comesBack(url.Values{"redirect_uri": {asked.Get("redirect_uri") + "x"}}, nil); response.StatusCode != http.StatusProxyAuthRequired {
		t.Fatalf("another address answers %d", response.StatusCode)
	}
	good := url.Values{"code": {"secret-code"}, "state": {asked.Get("state")}}
	for name, with := range map[string]url.Values{
		"another state":  {"code": {"secret-code"}, "state": {"guessed"}},
		"another issuer": {"code": {"secret-code"}, "state": {asked.Get("state")}, "iss": {"https://other.example"}},
		"refused":        {"error": {"access_denied"}, "state": {asked.Get("state")}},
	} {
		if response := app.comesBack(asked, with); response.StatusCode != http.StatusOK || response.Header.Get("Location") != "" {
			t.Fatalf("%s answers %d", name, response.StatusCode)
		}
		// Used up, whoever used it.
		if response := app.comesBack(asked, good); response.StatusCode != http.StatusProxyAuthRequired {
			t.Fatalf("%s: a second return answers %d", name, response.StatusCode)
		}
		if event := app.handsOver(); event.HandOver != "signIn" {
			t.Fatalf("%s: a page gets %+v", name, event)
		}
		asked = app.window()
		good.Set("state", asked.Get("state"))
	}
}

func TestWithoutTheScopeEverybodySignsInAsBefore(t *testing.T) {
	auth := newFakeAuth(t)
	auth.offers = false
	app := startSignIn(t, auth, t.TempDir())
	if event := app.handsOver(); event.HandOver != "page" {
		t.Fatalf("a page gets %+v", event)
	}
	app.start(t.Context())
	if event := app.next(); event.HandOver != "page" {
		t.Fatalf("a tap without anything to sign in to gives %+v", event)
	}

	// Named and refused all the same: this run goes without it.
	auth.set(func() { auth.offers = true })
	asked := app.window()
	response := app.comesBack(asked, url.Values{"error": {"invalid_scope"}, "state": {asked.Get("state")}})
	if response.Header.Get("Location") != "" {
		t.Fatalf("the refused scope leads to %q", response.Header.Get("Location"))
	}
	if event := app.handsOver(); event.HandOver != "page" {
		t.Fatalf("after the refusal a page gets %+v", event)
	}
}

func TestAHandOverThatFailsAsksForASignIn(t *testing.T) {
	auth := newFakeAuth(t)
	app := startSignIn(t, auth, t.TempDir())
	app.signsIn()
	for _, status := range []int{http.StatusUnauthorized, http.StatusServiceUnavailable, http.StatusNotFound} {
		auth.set(func() { auth.answer = status })
		if event := app.handsOver(); event.HandOver != "signIn" {
			t.Fatalf("after %d a page gets %+v", status, event)
		}
	}
	auth.set(func() { auth.answer, auth.slow = http.StatusNoContent, handOverWithin+time.Second })
	began := time.Now()
	if event := app.handsOver(); event.HandOver != "signIn" || time.Since(began) > handOverWithin+500*time.Millisecond {
		t.Fatalf("after %s a page gets %+v", time.Since(began), event)
	}
	auth.set(func() { auth.slow = 0 })
	if event := app.handsOver(); event.HandOver != "cookies" {
		t.Fatalf("a later page gets %+v", event)
	}
}

func TestAnotherAccountEmptiesThePages(t *testing.T) {
	auth := newFakeAuth(t)
	app := startSignIn(t, auth, t.TempDir())
	app.signsIn()

	// The person signed out on a page: the session ended for the app too, and the same person's new
	// sign-in keeps the pages.
	auth.set(func() { clear(auth.alive) })
	if event := app.handsOver(); event.HandOver != "signIn" {
		t.Fatalf("after the end of the session a page gets %+v", event)
	}
	app.signsIn()
	if app.emptiesPages() {
		t.Fatal("the same account empties the pages")
	}

	auth.set(func() { auth.person = "second" })
	app.signsIn()
	if !app.emptiesPages() {
		t.Fatal("the pages of the account before stay")
	}
	_ = os.Remove(filepath.Join(app.directory, emptyPagesFile))

	// A page's own form may have signed in anybody.
	auth.set(func() { auth.offers = false })
	if event := app.handsOver(); event.HandOver != "page" {
		t.Fatalf("without the scope a page gets %+v", event)
	}
	auth.set(func() { auth.offers = true })
	app.signsIn()
	if !app.emptiesPages() {
		t.Fatal("the pages of an unknown account stay")
	}
}

func TestASessionSealedWithAnotherKeyIsNone(t *testing.T) {
	auth, folder := newFakeAuth(t), t.TempDir()
	startSignIn(t, auth, folder).signsIn()
	other := newSignIn(folder, io.Discard, slog.New(slog.DiscardHandler))
	other.issuer = auth.URL
	other.open(bytes.Repeat([]byte{8}, stateKeySize))
	if event := other.cookies(t.Context()); event.HandOver != "signIn" {
		t.Fatalf("a page gets %+v", event)
	}
	if err := other.keep(session{RefreshToken: "new"}); err != nil {
		t.Fatalf("a new session cannot be kept: %v", err)
	}
}

func TestAnIDTokenOfAnotherSignInIsRefused(t *testing.T) {
	s := &signIn{issuer: "https://auth.example"}
	good := map[string]any{
		"iss": s.issuer, "aud": []string{"other", authClientID}, "azp": authClientID, "nonce": "n", "sub": "p",
		"exp": time.Now().Add(time.Minute).Unix(),
	}
	made := func(claims map[string]any) string {
		payload, _ := json.Marshal(claims)
		return fmt.Sprintf("e30.%s.c2ln", base64.RawURLEncoding.EncodeToString(payload))
	}
	if subject, err := s.subjectOf(made(good), "n"); err != nil || subject != "p" {
		t.Fatalf("a good token gives %q, %v", subject, err)
	}
	for name, value := range map[string]any{
		"iss": "https://other.example", "aud": "other", "azp": "other", "nonce": "m", "sub": "",
		"exp": time.Now().Add(-time.Hour).Unix(),
	} {
		bad := map[string]any{}
		for key := range good {
			bad[key] = good[key]
		}
		bad[name] = value
		if _, err := s.subjectOf(made(bad), "n"); err == nil {
			t.Errorf("a token with another %s is taken", name)
		}
	}
	if !slices.Contains([]string{"no ID token"}, func() string { _, err := s.subjectOf("", "n"); return err.Error() }()) {
		t.Error("a missing token is taken")
	}
}
