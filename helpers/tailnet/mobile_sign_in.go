//go:build lazurio_mobile

package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"tailscale.com/ipn"

	tailnetv1 "github.com/Lazurio/lazurio-app/helpers/tailnet/gen/lazurio/app/tailnet/v1"
)

// The person's one sign-in on a phone (docs/adr/0002, point 4, and docs/adr/0010, point 5), for both
// phones in one place. The app's own client signs in with Lazurio Auth in the system's sign-in window
// (RFC 8252, PKCE, the loopback return). When the node waits for its registration too, the app does it
// by itself (mobile_registration.go), or the return sends the same window on to the network's control
// server, where the person is signed in by then. A page that later needs a sign-in gets the session's
// cookies instead of a form.
//
// The refresh token stays here, sealed with the key of the Keychain or the Keystore. No token, code or
// cookie reaches the log, and the app gets only the cookies, for its web view.

const (
	lazurioAuthIssuer = "https://auth.lazurio.ai/realms/workspace"
	authClientID      = "lazurio-app"
	// Lazurio Auth takes a token of exactly this scope for the hand-over (Auth, docs/session-handover.md).
	handOverScope = "lazurio-session-handover"

	authorizationPath = "/protocol/openid-connect/auth"

	// handOverWithin is how long a page waits for one hand-over.
	handOverWithin = 5 * time.Second
	// authWithin bounds one request to Lazurio Auth.
	authWithin = 10 * time.Second
	clockSkew  = time.Minute
	// codeLasts is for how long Lazurio Auth takes a code.
	codeLasts = time.Minute

	// signInDirectory holds the sealed session, in the library's own folder.
	signInDirectory = "sign-in"
	// emptyPagesFile asks the app to empty its web view before it loads anything: another account
	// signed in, and the pages have cookies of their own. The app removes it afterwards.
	emptyPagesFile = "empty-pages"
)

// libraryEvent is one line of what only a phone has to hear from the library. It is no part of the
// helper protocol, like the phone's own events.
type libraryEvent struct {
	// The address to open in the system's sign-in window.
	Open string `json:"open,omitempty"`
	// Lazurio Auth signed the person in.
	SignedIn bool `json:"signedIn,omitempty"`
	// The system's window has nothing more to do.
	Close bool `json:"close,omitempty"`
	// The answer to a page that needs a sign-in: "cookies", "signIn" (the person signs in, in the
	// system's window) or "page" (Lazurio Auth offers no hand-over, so the page shows its own form).
	HandOver string `json:"handOver,omitempty"`
	// The Set-Cookie lines of Lazurio Auth, for the web view.
	Cookies []string `json:"cookies,omitempty"`
	// What the app shows of this device (mobile_registration.go).
	Device *deviceEvent `json:"device,omitempty"`
	// What becomes of a sign-in to an Integration (mobile_integration.go).
	Integration *integrationSaid `json:"integration,omitempty"`
}

var (
	needsSignIn = libraryEvent{HandOver: "signIn"}
	usesPage    = libraryEvent{HandOver: "page"}
)

// session is what the sealed store keeps. Without a refresh token nobody is signed in.
type session struct {
	RefreshToken string `json:"refreshToken"`
	// Whose sign-in the pages hold: a fingerprint, someElse when a page's own form may have signed
	// anybody in, or nothing when the app never signed them in.
	Account string `json:"account"`
}

const (
	sessionKey = ipn.StateKey("session")
	someElse   = "unknown"
)

type signIn struct {
	issuer string
	http   *http.Client
	logger *slog.Logger
	// The library's folder.
	directory string
	// The proxy's port, which also takes the return: it is kept open for as long as the app runs.
	port         uint32
	registration *registration

	sayMu sync.Mutex
	out   io.Writer

	// opened is closed once the store is there: its key comes with the node's.
	opened chan struct{}
	once   sync.Once
	store  *sealedStore

	// mu guards the session: one exchange or refresh at a time.
	mu sync.Mutex
	// starting drops a second tap.
	starting atomic.Bool
	// Lazurio Auth named the scope and refused it all the same: this run goes without it.
	refused atomic.Bool
	// signIns counts the sign-ins and the ends of a session, so a change in between is seen.
	signIns atomic.Int64
	// changed hears of each of them.
	changed func()

	returnMu sync.Mutex
	awaited  *awaitedReturn
}

// awaitedReturn is the one sign-in whose return is taken, once.
type awaitedReturn struct {
	path, state, nonce, verifier string
}

func newSignIn(directory string, out io.Writer, logger *slog.Logger) *signIn {
	person := &signIn{
		issuer: lazurioAuthIssuer, directory: directory, out: out, logger: logger,
		opened: make(chan struct{}), changed: func() {},
		http: &http.Client{
			Timeout: authWithin,
			// A connection kept over the app's sleep would be dead.
			Transport:     &http.Transport{DisableKeepAlives: true, ForceAttemptHTTP2: true},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
	person.registration = newRegistration(person, logger)
	return person
}

func (s *signIn) say(event libraryEvent) {
	line, err := json.Marshal(event)
	if err != nil {
		return
	}
	s.sayMu.Lock()
	defer s.sayMu.Unlock()
	_, _ = s.out.Write(append(line, '\n'))
}

// open gives the sealed session its key. One that does not open is no session, never an error: the
// person signs in again.
func (s *signIn) open(key []byte) {
	s.once.Do(func() {
		defer close(s.opened)
		if s.directory == "" {
			return
		}
		folder := filepath.Join(s.directory, signInDirectory)
		if err := os.MkdirAll(folder, 0o700); err != nil {
			s.logger.Error("sign-in: no folder for the session", "error", err)
			return
		}
		store, err := openSealedStore(folder, key)
		if errors.Is(err, errStateUnreadable) {
			s.logger.Warn("sign-in: the sealed session does not open")
			_ = os.Remove(filepath.Join(folder, sealedStateFile))
			store, err = openSealedStore(folder, key)
		}
		if err != nil {
			s.logger.Error("sign-in: no store for the session", "error", err)
			return
		}
		s.store = store
	})
}

func (s *signIn) read() session {
	var kept session
	if s.store != nil {
		if data, err := s.store.ReadState(sessionKey); err == nil {
			_ = json.Unmarshal(data, &kept)
		}
	}
	return kept
}

func (s *signIn) keep(next session) error {
	if s.store == nil {
		return errors.New("no store")
	}
	data, err := json.Marshal(next) //nolint:gosec // The store seals it.
	if err != nil {
		return err
	}
	return s.store.WriteState(sessionKey, data)
}

// forget keeps only whose sign-in the pages hold.
func (s *signIn) forget(account string) {
	s.signIns.Add(1)
	s.changed()
	if err := s.keep(session{Account: account}); err != nil {
		s.logger.Error("sign-in: the ended session stays", "error", err)
	}
}

// current gives a mark of the session, which another sign-in or the session's end changes, and whether
// somebody is signed in at all.
func (s *signIn) current(ctx context.Context) (mark int64, signedIn bool) {
	select {
	case <-s.opened:
	case <-ctx.Done():
		return 0, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.signIns.Load(), s.read().RefreshToken != ""
}

// start opens the window for a sign-in. It asks for the app's scopes only when Lazurio Auth names them,
// because Keycloak refuses the whole sign-in for a scope it does not know. Without the hand-over the
// node and the pages sign in separately.
func (s *signIn) start(ctx context.Context) {
	if !s.starting.CompareAndSwap(false, true) {
		return
	}
	defer s.starting.Store(false)
	scopes := s.offered(ctx)
	if !slices.Contains(scopes, handOverScope) {
		if node := s.registration.leaveApp(ctx); node != "" {
			s.say(libraryEvent{Open: node})
		} else {
			s.say(usesPage)
		}
		return
	}
	next := &awaitedReturn{path: "/callback/" + secret(), state: secret(), nonce: secret(), verifier: secret()}
	s.returnMu.Lock()
	s.awaited = next
	s.returnMu.Unlock()
	challenge := sha256.Sum256([]byte(next.verifier))
	s.say(libraryEvent{Open: s.issuer + authorizationPath + "?" + url.Values{
		"response_type":         {"code"},
		"client_id":             {authClientID},
		"redirect_uri":          {s.returnAddress(next)},
		"scope":                 {strings.Join(append([]string{"openid"}, scopes...), " ")},
		"state":                 {next.state},
		"nonce":                 {next.nonce},
		"code_challenge":        {base64.RawURLEncoding.EncodeToString(challenge[:])},
		"code_challenge_method": {"S256"},
	}.Encode()})
}

func secret() string {
	random := make([]byte, 32)
	_, _ = rand.Read(random) // It never fails: Go ends the process instead.
	return base64.RawURLEncoding.EncodeToString(random)
}

func (s *signIn) returnAddress(awaited *awaitedReturn) string {
	return fmt.Sprintf("http://127.0.0.1:%d%s", s.port, awaited.path)
}

// openNode opens the control server's own page of the node, the last way to register it.
func (s *signIn) openNode(ctx context.Context) {
	if node := s.registration.leaveApp(ctx); node != "" {
		s.say(libraryEvent{Open: node})
	}
}

// offered gives those of the app's scopes that Lazurio Auth names. When it does not answer, all of
// them: the window or the page says so better than this could.
func (s *signIn) offered(ctx context.Context) []string {
	scopes := []string{handOverScope, directoryScope}
	if s.refused.Load() {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, handOverWithin)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, s.issuer+"/.well-known/openid-configuration", nil)
	if err != nil {
		return scopes
	}
	var discovery struct {
		Scopes []string `json:"scopes_supported"`
	}
	if status, _, err := s.ask(request, &discovery); err != nil || status != http.StatusOK {
		return scopes
	}
	return slices.DeleteFunc(scopes, func(scope string) bool { return !slices.Contains(discovery.Scopes, scope) })
}

// ask sends the request and reads a JSON answer, also of a refusal. An error never names an address:
// the one of a request may hold a code.
func (s *signIn) ask(request *http.Request, answer any) (int, http.Header, error) {
	response, err := s.http.Do(request)
	if err != nil {
		return 0, nil, errNoAnswer
	}
	defer func() { _ = response.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	if err != nil {
		return 0, nil, errors.New("the answer of Lazurio Auth broke off")
	}
	if len(bytes.TrimSpace(body)) > 0 && json.Unmarshal(body, answer) != nil && response.StatusCode == http.StatusOK {
		return 0, nil, errors.New("the answer of Lazurio Auth is no JSON")
	}
	return response.StatusCode, response.Header, nil
}

type tokens struct {
	Access  string `json:"access_token"`
	Refresh string `json:"refresh_token"`
	ID      string `json:"id_token"`
	Scope   string `json:"scope"`
	Error   string `json:"error"`
}

func (s *signIn) token(ctx context.Context, form url.Values) (int, tokens, error) {
	form.Set("client_id", authClientID)
	request, err := http.NewRequestWithContext(
		ctx, http.MethodPost, s.issuer+"/protocol/openid-connect/token", strings.NewReader(form.Encode()))
	if err != nil {
		return 0, tokens{}, err
	}
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	var answer tokens
	status, _, err := s.ask(request, &answer)
	return status, answer, err
}

// take answers the return of the awaited sign-in on the proxy's port and tells whether the request
// was one. The window is then done: the app registers the node by itself once it is in front again, or
// waits for the person's tap. Only where neither is possible does it go on to the control server's page.
func (s *signIn) take(w http.ResponseWriter, r *http.Request) bool {
	if r.Method != http.MethodGet || r.URL.Host != "" {
		return false
	}
	s.returnMu.Lock()
	awaited := s.awaited
	if awaited == nil || r.URL.Path != awaited.path || r.Host != fmt.Sprintf("127.0.0.1:%d", s.port) {
		s.returnMu.Unlock()
		return false
	}
	s.awaited = nil
	s.returnMu.Unlock()

	// The browser may leave in the middle, and the code works only once.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 2*authWithin)
	defer cancel()
	err := s.finish(ctx, awaited, r.URL.Query())
	if err != nil {
		s.logger.Warn("sign-in: not finished", "error", err)
	}
	if errors.Is(err, errNoAnswer) {
		go s.finishLater(context.WithoutCancel(r.Context()), awaited, r.URL.Query())
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	if err == nil {
		defer s.registration.signedIn()
	}
	switch {
	case errors.Is(err, errDenied), errors.Is(err, errNoAnswer):
	case err == nil && !s.registration.needsBrowser(ctx):
		s.say(libraryEvent{Close: true})
	default:
		if node := s.registration.leaveApp(ctx); node != "" {
			http.Redirect(w, r, node, http.StatusFound)
			return true
		}
	}
	words := returnWords(r.Header.Get("Accept-Language"), err)
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = fmt.Fprintf(w, returnPage, words[0], words[1], words[2])
	return true
}

// finishLater tries again for as long as the code is good. Android takes the network from an app five
// seconds after a browser's window covered it, unless that browser holds on to the app, and gives it
// back once the person closes the window.
func (s *signIn) finishLater(ctx context.Context, awaited *awaitedReturn, query url.Values) {
	ctx, cancel := context.WithTimeout(ctx, codeLasts)
	defer cancel()
	err := errNoAnswer
	for errors.Is(err, errNoAnswer) {
		select {
		case <-time.After(time.Second):
			err = s.finish(ctx, awaited, query)
		case <-ctx.Done():
			return
		}
	}
	if err != nil {
		s.logger.Warn("sign-in: not finished later either", "error", err)
		return
	}
	s.registration.signedIn()
}

var errNoAnswer = errors.New("no answer from Lazurio Auth")

// errDenied is a return that no sign-in of this app stands behind, or one the person refused.
var errDenied = errors.New("not signed in by Lazurio Auth")

func (s *signIn) finish(ctx context.Context, awaited *awaitedReturn, query url.Values) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	// RFC 9207: a return that names an issuer must name this one.
	if query.Get("state") != awaited.state || (query.Has("iss") && query.Get("iss") != s.issuer) {
		return errDenied
	}
	if query.Get("error") == "invalid_scope" {
		s.refused.Store(true)
		return errors.New("the hand-over is refused, so this run goes without it")
	}
	if query.Get("code") == "" {
		return errDenied
	}
	status, answer, err := s.token(ctx, url.Values{
		"grant_type": {"authorization_code"}, "code": {query.Get("code")},
		"redirect_uri": {s.returnAddress(awaited)}, "code_verifier": {awaited.verifier},
	})
	if err != nil {
		return err
	}
	if status != http.StatusOK || answer.Refresh == "" {
		return fmt.Errorf("no tokens (%d)", status)
	}
	subject, err := s.subjectOf(answer.ID, awaited.nonce)
	if err != nil {
		return err
	}
	sum := sha256.Sum256([]byte(s.issuer + "\n" + subject))
	account := hex.EncodeToString(sum[:])
	if last := s.read().Account; last != "" && last != account {
		// Before the session counts, so that no start in between shows the pages of the one before.
		if err := os.WriteFile(filepath.Join(s.directory, emptyPagesFile), nil, 0o600); err != nil {
			return fmt.Errorf("the pages of the account before cannot be emptied: %w", err)
		}
		s.registration.anotherAccount()
	}
	if err := s.keep(session{RefreshToken: answer.Refresh, Account: account}); err != nil {
		return fmt.Errorf("the session cannot be kept: %w", err)
	}
	s.signIns.Add(1)
	s.changed()
	s.logger.Info("sign-in: signed in")
	s.say(libraryEvent{SignedIn: true})
	return nil
}

// subjectOf reads the person out of the ID token. It came straight from Lazurio Auth in answer to this
// sign-in's code and verifier, so its signature adds nothing (OIDC Core 3.1.3.7).
func (s *signIn) subjectOf(idToken, nonce string) (string, error) {
	parts := strings.Split(idToken, ".")
	var claims struct {
		Issuer   string          `json:"iss"`
		Audience json.RawMessage `json:"aud"`
		Party    string          `json:"azp"`
		Nonce    string          `json:"nonce"`
		Subject  string          `json:"sub"`
		Expires  int64           `json:"exp"`
	}
	if len(parts) != 3 {
		return "", errors.New("no ID token")
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || json.Unmarshal(payload, &claims) != nil {
		return "", errors.New("the ID token cannot be read")
	}
	var audiences []string
	if json.Unmarshal(claims.Audience, &audiences) != nil {
		audiences = make([]string, 1)
		_ = json.Unmarshal(claims.Audience, &audiences[0])
	}
	switch {
	case claims.Issuer != s.issuer, !slices.Contains(audiences, authClientID),
		(claims.Party != "" || len(audiences) > 1) && claims.Party != authClientID,
		claims.Nonce != nonce, claims.Subject == "",
		time.Unix(claims.Expires, 0).Add(clockSkew).Before(time.Now()):
		return "", errors.New("the ID token is not of this sign-in")
	}
	return claims.Subject, nil
}

// handOver answers a page that needs a sign-in, within handOverWithin. What takes longer runs on
// alone, because a refresh that is cut off could lose a new refresh token.
func (s *signIn) handOver(ctx context.Context) {
	answer := make(chan libraryEvent, 1)
	go func() { answer <- s.cookies(ctx) }()
	select {
	case found := <-answer:
		s.say(found)
	case <-time.After(handOverWithin):
		s.logger.Warn("sign-in: the hand-over took too long")
		s.say(needsSignIn)
	case <-ctx.Done():
	}
}

func (s *signIn) cookies(ctx context.Context) libraryEvent {
	select {
	case <-s.opened:
	case <-ctx.Done():
		return needsSignIn
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	kept := s.read()
	if kept.RefreshToken == "" {
		if slices.Contains(s.offered(ctx), handOverScope) {
			return needsSignIn
		}
		if kept.Account != "" {
			s.forget(someElse)
		}
		return usesPage
	}
	access, err := s.accessOf(ctx, kept, handOverScope)
	if err != nil {
		if s.read().Account == someElse {
			return usesPage
		}
		return needsSignIn
	}
	request, err := s.handOverRequest(ctx, access)
	if err != nil {
		return needsSignIn
	}
	var refusal struct{}
	status, header, err := s.ask(request, &refusal)
	if err != nil || status != http.StatusNoContent || len(header.Values("Set-Cookie")) == 0 {
		s.logger.Warn("sign-in: not handed over", "status", status)
		return needsSignIn
	}
	s.logger.Info("sign-in: handed over")
	return libraryEvent{HandOver: "cookies", Cookies: header.Values("Set-Cookie")}
}

// errSignInAgain is a session Lazurio Auth no longer takes, or one that lacks what is asked for.
var errSignInAgain = errors.New("the person has to sign in again")

// access gives an access token of exactly one scope.
func (s *signIn) access(ctx context.Context, scope string) (string, error) {
	select {
	case <-s.opened:
	case <-ctx.Done():
		return "", errNoAnswer
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	kept := s.read()
	if kept.RefreshToken == "" {
		return "", errSignInAgain
	}
	return s.accessOf(ctx, kept, scope)
}

// accessOf refreshes the session for the scope; the caller holds mu. A refresh is never broken off,
// because a new refresh token could get lost with it.
func (s *signIn) accessOf(ctx context.Context, kept session, scope string) (string, error) {
	status, answer, err := s.token(context.WithoutCancel(ctx), url.Values{
		"grant_type": {"refresh_token"}, "refresh_token": {kept.RefreshToken}, "scope": {scope},
	})
	switch {
	case err != nil:
		s.logger.Warn("sign-in: no token", "scope", scope, "error", err)
		return "", err
	case answer.Error == "invalid_scope":
		s.logger.Warn("sign-in: the session does not have the scope", "scope", scope)
		if scope == handOverScope {
			// Lazurio Auth no longer offers the hand-over, so the pages sign in by forms of their own.
			s.forget(someElse)
		}
		return "", errSignInAgain
	case status == http.StatusBadRequest || status == http.StatusUnauthorized:
		s.logger.Info("sign-in: the session ended")
		s.forget(kept.Account)
		return "", errSignInAgain
	case status != http.StatusOK:
		s.logger.Warn("sign-in: no token", "scope", scope, "status", status)
		return "", errNoAnswer
	}
	if answer.Refresh != "" && answer.Refresh != kept.RefreshToken {
		kept.RefreshToken = answer.Refresh
		if err := s.keep(kept); err != nil {
			s.logger.Error("sign-in: the new refresh token is not kept", "error", err)
		}
	}
	return answer.Access, nil
}

// handOverRequest asks for the session's cookies. No body, no query and no Origin: Lazurio Auth refuses
// anything else.
func (s *signIn) handOverRequest(ctx context.Context, access string) (*http.Request, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, s.issuer+"/lazurio-session-handover/session", nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Authorization", "Bearer "+access)
	return request, nil
}

// startsWithSignIn is the node's service with the sealed session opened by the same key.
type startsWithSignIn struct {
	*Nodes
	signIn       *signIn
	integrations *integrations
}

func (n startsWithSignIn) Start(request *tailnetv1.StartNode) (*tailnetv1.NodeState, func(), error) {
	n.signIn.open(request.GetStateKey())
	n.integrations.recover()
	state, begin, err := n.Nodes.Start(request)
	if err == nil {
		n.signIn.registration.begin(
			ownNode{n.Nodes, request.GetTailnet()}, request, state.GetStarting().GetHadNoState())
	}
	return state, begin, err
}

// returnPage is what the window shows until the app closes it.
const returnPage = `<!doctype html>
<html lang="%s">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="light dark">
<title>Lazurio App</title>
<style>body{font:17px/1.5 system-ui;margin:20vh auto;max-width:22em;padding:0 24px;text-align:center}</style>
<h1 style="font-size:22px">%s</h1>
<p>%s</p>
`

func returnWords(language string, result error) [3]string {
	czech := strings.HasPrefix(strings.ToLower(language), "cs")
	switch {
	case czech && result == nil:
		return [3]string{"cs", "Jste přihlášeni", "Vraťte se do Lazurio App."}
	// The app tries again by itself (finishLater).
	case czech && errors.Is(result, errNoAnswer):
		return [3]string{"cs", "Vraťte se do Lazurio App", "Přihlášení se dokončí tam."}
	case czech:
		return [3]string{"cs", "Přihlášení se nedokončilo", "Vraťte se do Lazurio App a zkuste to znovu."}
	case result == nil:
		return [3]string{"en", "You are signed in", "Go back to Lazurio App."}
	case errors.Is(result, errNoAnswer):
		return [3]string{"en", "Go back to Lazurio App", "The sign-in finishes there."}
	default:
		return [3]string{"en", "The sign-in did not finish", "Go back to Lazurio App and try again."}
	}
}
