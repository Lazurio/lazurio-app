//go:build lazurio_mobile

package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime/debug"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	tailnetv1 "github.com/Lazurio/lazurio-app/helpers/tailnet/gen/lazurio/app/tailnet/v1"
)

const (
	testControl = "headscale.example-org.lazurio.io"
	testAuth    = "auth.lazurio.ai"
)

// registrationCase is one of packages/shared/registration/phone-cases.json.
type registrationCase struct {
	Name           string            `json:"name"`
	Node           string            `json:"node"`
	Session        bool              `json:"session"`
	Switch         *string           `json:"switch"`
	Server         string            `json:"server"`
	Steps          []string          `json:"steps"`
	During         map[string]string `json:"during"`
	Confirmed      int               `json:"confirmed"`
	Runs           bool              `json:"runs"`
	Step           string            `json:"step"`
	Problem        string            `json:"problem"`
	Personal       bool              `json:"personal"`
	AccountUnknown bool              `json:"accountUnknown"`
	Account        string            `json:"account"`
	Opened         int               `json:"opened"`
}

// world plays the control server, Lazurio Auth, the phone's clock, its node and the app, all in memory,
// so that hours pass in no time. The control server answers as Headscale does (Machines,
// workloads/conglomerate-host/proofs/app-registration.ts).
type world struct {
	t   *testing.T
	log *bytes.Buffer
	dir string

	mu     sync.Mutex
	server string // what a server does wrong
	during map[string]string
	allow  string // the value of the switch, "" without it

	// The control server.
	asked     int
	current   string // the id of the node's newest registration
	used      map[string]bool
	states    map[string]string // the state cookie of a sign-in: the id it is for
	confirmed int
	account   string // who confirmed last
	expired   map[string]bool

	// Lazurio Auth.
	person   string
	sessions map[string]string // refresh token or cookie: the person
	codes    map[string]string
	nonce    string

	// The phone.
	clock    time.Duration
	keys     int
	key      string // of a node that runs
	waits    bool
	hadState bool
	address  string // what the node says of its sign-in, "" when it lost it
	app      *signIn
	end      context.CancelFunc
	ended    bool
	away     bool
	last     deviceEvent
	opened   []string
	closed   int
	fromApp  []string // the requests of the walks
}

func (w *world) id(number int) string { return fmt.Sprintf("hskey-authreq-%024d", number) }

// RoundTrip is the whole internet of the phone.
func (w *world) RoundTrip(request *http.Request) (*http.Response, error) {
	if err := request.Context().Err(); err != nil {
		return nil, err
	}
	recorder := httptest.NewRecorder()
	step := ""
	var after func()
	lost := false
	switch request.URL.Host {
	case testControl:
		step, after, lost = w.control(recorder, request)
	case testAuth:
		step, lost = w.auth(recorder, request)
	default:
		w.t.Errorf("the app asks %s", request.URL.Host)
		return nil, errors.New("no such host")
	}
	w.mu.Lock()
	event := w.during[step]
	delete(w.during, step)
	w.mu.Unlock()
	if event != "" {
		w.do(event)
	}
	if after != nil {
		after()
	}
	if lost {
		return nil, errors.New("no answer")
	}
	response := recorder.Result()
	response.Request = request
	return response, nil
}

func (w *world) control(answer http.ResponseWriter, r *http.Request) (step string, after func(), lost bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.fromApp = append(w.fromApp, r.Method+" "+r.URL.Path)
	if _, err := r.Cookie("KEYCLOAK_IDENTITY"); err == nil {
		w.t.Error("the control server gets the session of Lazurio Auth")
	}
	if w.away {
		w.t.Errorf("the app asks the control server for %s while it is away", r.URL.Path)
	}
	if w.server == "control server down" {
		return "", nil, true
	}
	switch id, confirms := strings.CutPrefix(r.URL.Path, confirmPath); {
	case confirms:
		w.confirmed++
		if w.server == "confirmation lost before it counts" {
			return "confirmation", nil, true
		}
		cookie, err := r.Cookie(confirmCookie)
		if r.Method != http.MethodPost || err != nil || cookie.Value != r.PostFormValue(confirmCookie) || cookie.Value != "secret-of-"+id {
			w.t.Errorf("the confirmation is %s with %v", r.Method, err)
			answer.WriteHeader(http.StatusForbidden)
			return "confirmation", nil, false
		}
		if w.used[id] {
			answer.WriteHeader(http.StatusGone)
			return "confirmation", nil, false
		}
		w.used[id] = true
		if w.server != "confirmation counts for nothing" && id == w.current {
			after = func() { w.joins(w.account) }
		}
		w.account = w.sessions["confirming"]
		answer.WriteHeader(http.StatusOK)
		return "confirmation", after, w.server == "confirmation lost after it counts"
	case r.URL.Path == callbackPath:
		w.callback(answer, r)
		return "callback", nil, false
	}
	id := strings.TrimPrefix(r.URL.Path, registerPath)
	if w.used[id] || w.expired[id] {
		answer.WriteHeader(http.StatusGone)
		return "register", nil, false
	}
	state := "secret-state-" + id
	w.states[state] = id
	query := url.Values{
		"client_id": {"tailnet-example-org"}, "redirect_uri": {"https://" + testControl + callbackPath},
		"response_type": {"code"}, "scope": {"openid"}, "state": {state},
	}
	to, more := lazurioAuthIssuer+authorizationPath, ""
	switch w.server {
	case "register: another host":
		to = "https://auth.lazurio.ai.example.com/realms/workspace" + authorizationPath
	case "register: another return":
		query.Set("redirect_uri", "https://other.example-org.lazurio.io"+callbackPath)
	case "register: a parameter twice":
		more = "&redirect_uri=https%3A%2F%2Fother.example.com"
	case "register: a request object":
		query.Set("request_uri", "https://other.example.com")
	case "register: another response mode":
		query.Set("response_mode", "form_post")
	}
	http.SetCookie(answer, &http.Cookie{Name: "headscale_state", Value: state, Path: callbackPath, Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode})
	http.Redirect(answer, r, to+"?"+query.Encode()+more, http.StatusFound)
	return "register", nil, false
}

func (w *world) callback(answer http.ResponseWriter, r *http.Request) {
	state, err := r.Cookie("headscale_state")
	id := w.states[r.URL.Query().Get("state")]
	person := w.codes[r.URL.Query().Get("code")]
	delete(w.codes, r.URL.Query().Get("code"))
	if err != nil || state.Value != r.URL.Query().Get("state") || id == "" || person == "" {
		w.t.Errorf("the control server does not know the sign-in that comes back: %v", err)
		answer.WriteHeader(http.StatusBadRequest)
		return
	}
	if w.server == "outsider" {
		answer.WriteHeader(http.StatusUnauthorized)
		return
	}
	w.sessions["confirming"] = person
	cookie := http.Cookie{ //nolint:gosec // Changed below into the wrong ones.
		Name: confirmCookie, Value: "secret-of-" + id, Path: confirmPath + id, Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode,
	}
	to := confirmPath + id
	switch w.server {
	case "callback: another id":
		to = confirmPath + w.id(999)
	case "cookie: for the domain":
		cookie.Domain = "example-org.lazurio.io"
	case "cookie: another path":
		cookie.Path = "/register"
	}
	if w.server != "cookie: none" {
		http.SetCookie(answer, &cookie)
	}
	if w.server == "cookie: twice" {
		cookie.Value = "secret-other"
		http.SetCookie(answer, &cookie)
	}
	http.Redirect(answer, r, to, http.StatusSeeOther)
}

func (w *world) auth(answer http.ResponseWriter, r *http.Request) (step string, lost bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if _, err := r.Cookie(confirmCookie); err == nil {
		w.t.Error("Lazurio Auth gets a cookie of the control server")
	}
	person := func(scope string) string {
		token, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer secret-access-"+scope+"-")
		return w.sessions[token]
	}
	reply := func(status int, value any) {
		answer.WriteHeader(status)
		_ = json.NewEncoder(answer).Encode(value)
	}
	switch strings.TrimPrefix(r.URL.Path, "/realms/workspace") {
	case "/.well-known/openid-configuration":
		reply(http.StatusOK, map[string]any{"scopes_supported": []string{"openid", handOverScope, directoryScope}})
		return "discovery", false
	case "/protocol/openid-connect/token":
		w.token(r, reply)
		return "token", false
	case "/lazurio-network-directory/networks":
		if w.server == "no list" {
			reply(http.StatusServiceUnavailable, map[string]string{"error": "network_directory_unavailable"})
			return "list", false
		}
		if person(directoryScope) == "" || r.Method != http.MethodGet || r.URL.RawQuery != "" {
			reply(http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
			return "list", false
		}
		_, _ = answer.Write(w.list())
		return "list", false
	case "/lazurio-session-handover/session":
		signedIn := person(handOverScope)
		if signedIn == "" || r.Method != http.MethodPost || r.ContentLength != 0 {
			reply(http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
			return "hand-over", false
		}
		cookie := "secret-cookie-" + signedIn
		w.sessions[cookie] = signedIn
		http.SetCookie(answer, &http.Cookie{ //nolint:gosec // As the real one.
			Name: "KEYCLOAK_IDENTITY", Value: cookie, Path: "/realms/workspace/", Secure: true, HttpOnly: true, SameSite: http.SameSiteNoneMode,
		})
		answer.WriteHeader(http.StatusNoContent)
		return "hand-over", false
	case authorizationPath:
		w.authorize(answer, r)
		return "authorization", false
	}
	w.t.Errorf("Lazurio Auth is asked for %s", r.URL.Path)
	return "", true
}

func (w *world) authorize(answer http.ResponseWriter, r *http.Request) {
	cookie, err := r.Cookie("KEYCLOAK_IDENTITY")
	if err != nil || w.server == "authorization: a page" {
		_, _ = answer.Write([]byte("<form>"))
		return
	}
	asked := r.URL.Query()
	if asked.Get("redirect_uri") != "https://"+testControl+callbackPath {
		w.t.Error("the app has Lazurio Auth return elsewhere")
	}
	code := "secret-code-" + asked.Get("state")
	w.codes[code] = w.sessions[cookie.Value]
	back := asked.Get("redirect_uri")
	state := asked.Get("state")
	switch w.server {
	case "authorization: another host":
		back = "https://other.example.com" + callbackPath
	case "authorization: another state":
		state = "secret-other"
	}
	http.Redirect(answer, r, back+"?"+url.Values{"code": {code}, "state": {state}, "iss": {lazurioAuthIssuer}}.Encode(), http.StatusFound) //nolint:gosec // Lazurio Auth of a test.
}

func (w *world) token(r *http.Request, reply func(int, any)) {
	if r.PostFormValue("grant_type") == "authorization_code" {
		refresh := "secret-refresh-" + w.person
		w.sessions[refresh] = w.person
		claims, _ := json.Marshal(map[string]any{
			"iss": lazurioAuthIssuer, "aud": authClientID, "azp": authClientID, "nonce": w.nonce, "sub": w.person,
			"exp": time.Now().Add(time.Minute).Unix(),
		})
		reply(http.StatusOK, map[string]string{
			"access_token": "secret-wide", "refresh_token": refresh,
			"id_token": "e30." + base64.RawURLEncoding.EncodeToString(claims) + ".c2ln",
		})
		return
	}
	refresh, scope := r.PostFormValue("refresh_token"), r.PostFormValue("scope")
	switch {
	case w.sessions[refresh] == "":
		reply(http.StatusBadRequest, map[string]string{"error": "invalid_grant"})
	case scope == directoryScope && w.server == "session without the list":
		reply(http.StatusBadRequest, map[string]string{"error": "invalid_scope"})
	default:
		reply(http.StatusOK, map[string]string{"access_token": "secret-access-" + scope + "-" + refresh, "refresh_token": refresh})
	}
}

func (w *world) list() []byte {
	entry := `{"tailnet": "example-org", "controlUrl": "https://` + testControl + `", "organizations": [], "domains": ["example-org.lazurio.io"]}`
	networks, personal := entry, ""
	switch w.server {
	case "network not listed":
		networks = strings.ReplaceAll(entry, "example-org", "other-org")
	case "another control server listed":
		networks = strings.ReplaceAll(entry, testControl, "headscale.other-org.lazurio.io")
	case "network listed twice":
		networks = entry + "," + entry
	case "personal network":
		networks, personal = "", `, "personalNetworks": [`+entry+`]`
	}
	allow := ""
	if w.allow != "" {
		allow = `, "appRegistration": ` + w.allow
	}
	// A name in another case is another name.
	return []byte(`{"schema": "lazurio.network-directory.v1", "networks": [` + networks + `]` + personal + allow + `, "AppRegistration": true}`)
}

// The node, as the library sees it.

func (w *world) report() *tailnetv1.NodeState {
	w.mu.Lock()
	defer w.mu.Unlock()
	switch {
	case w.waits:
		return needsLogin(w.address)
	case w.key != "":
		return &tailnetv1.NodeState{State: &tailnetv1.NodeState_Running{Running: &tailnetv1.Running{
			Addresses: []string{"fd7a::1", "100.64.0.7"}, Name: "lazurio-app-phone", NodeKey: w.key,
		}}}
	}
	return nil
}

func (w *world) look(context.Context) (*tailnetv1.NodeState, error) { return w.report(), nil }

func (w *world) requestLogin(context.Context) error {
	w.mu.Lock()
	waits := w.waits
	if waits && w.server != "no new address" && (w.address == "" || w.expired[w.current]) {
		w.ask()
	}
	app := w.app
	w.mu.Unlock()
	if !waits {
		return errNoSignInWaits
	}
	app.registration.reported(w.report())
	return nil
}

// ask gives the node a new registration; the caller holds mu.
func (w *world) ask() {
	w.asked++
	w.current = w.id(w.asked)
	w.waits, w.key = true, ""
	switch w.address = "https://" + testControl + registerPath + w.current; w.server {
	case "address /auth/":
		w.address = "https://" + testControl + "/auth/" + w.current
	case "address of another host":
		w.address = "https://other.example.com" + registerPath + w.current
	case "address with a query":
		w.address += "?next=1"
	}
}

// joins lets the node in.
func (w *world) joins(account string) {
	w.mu.Lock()
	w.keys++
	w.waits, w.account, w.key = false, account, "nodekey:"+hex.EncodeToString(bytes.Repeat([]byte{byte(w.keys)}, 32)) //nolint:gosec // A small number.
	app, ended := w.app, w.ended
	w.mu.Unlock()
	if !ended {
		app.registration.reported(w.report())
	}
}

// Write takes what the library says to the app.
func (w *world) Write(line []byte) (int, error) {
	var event libraryEvent
	if err := json.Unmarshal(line, &event); err != nil {
		w.t.Errorf("%s: %v", line, err)
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if event.Device != nil {
		w.last = *event.Device
	}
	if event.Open != "" {
		w.opened = append(w.opened, event.Open)
	}
	if event.Close {
		w.closed++
	}
	return len(line), nil
}

// start is a start of the app: nothing of the memory is left.
func (w *world) start() {
	ctx, cancel := context.WithCancel(context.Background())
	person := newSignIn(filepath.Join(w.dir, "library"), w, slog.New(slog.NewTextHandler(w.log, &slog.HandlerOptions{Level: slog.LevelDebug})))
	person.port, person.http.Transport = 4711, w
	person.registration.now = func() time.Time {
		w.mu.Lock()
		defer w.mu.Unlock()
		return time.Now().Add(w.clock).Round(0)
	}
	w.mu.Lock()
	if w.key == "" {
		w.ask()
	}
	hadState := w.hadState
	w.app, w.end, w.ended, w.last, w.hadState = person, cancel, false, deviceEvent{}, true
	w.mu.Unlock()
	person.open(bytes.Repeat([]byte{7}, stateKeySize))
	go person.registration.follow(ctx)
	person.registration.begin(w, &tailnetv1.StartNode{Tailnet: "example-org", ControlUrl: "https://" + testControl}, !hadState)
	person.registration.reported(w.report())
}

// signIn is the person's sign-in in the system's window, as the app hears of its return.
func (w *world) signIn() {
	w.app.start(context.Background())
	w.mu.Lock()
	opened, _ := url.Parse(w.opened[len(w.opened)-1])
	w.nonce = opened.Query().Get("nonce")
	w.mu.Unlock()
	if !strings.HasPrefix(opened.String(), lazurioAuthIssuer+authorizationPath+"?") {
		w.t.Fatalf("the window opens %s", opened)
	}
	back, _ := url.Parse(opened.Query().Get("redirect_uri"))
	request := httptest.NewRequest(http.MethodGet, back.Path+"?"+url.Values{"code": {"secret-code"}, "state": {opened.Query().Get("state")}}.Encode(), nil)
	request.Host = back.Host
	recorder := httptest.NewRecorder()
	if !w.app.take(recorder, request) {
		w.t.Fatal("the return is not taken")
	}
	if to := recorder.Header().Get("Location"); to != "" {
		w.mu.Lock()
		w.opened = append(w.opened, to)
		w.mu.Unlock()
	}
}

func (w *world) do(step string) {
	w.t.Helper()
	word, rest, _ := strings.Cut(step, " ")
	switch {
	case step == "signIn":
		w.signIn()
	case step == "signIn as another":
		w.mu.Lock()
		w.person = "second"
		w.mu.Unlock()
		w.signIn()
	case step == "session ends":
		w.mu.Lock()
		clear(w.sessions)
		w.mu.Unlock()
	case step == "a page finds the session ended":
		w.mu.Lock()
		clear(w.sessions)
		w.mu.Unlock()
		w.app.handOver(context.Background())
	case step == "tap":
		w.app.registration.tap()
	case step == "open in the browser":
		w.app.openNode(context.Background())
	case step == "left", step == "returned":
		w.mu.Lock()
		w.away = step == "left"
		w.mu.Unlock()
		if step == "left" {
			w.app.registration.left()
		} else {
			w.app.registration.returned()
		}
	case step == "app ends":
		w.mu.Lock()
		w.end()
		w.ended = true
		w.mu.Unlock()
	case step == "admin disconnects", step == "admin removes":
		w.mu.Lock()
		w.waits, w.key, w.address = true, "", ""
		w.mu.Unlock()
		w.app.registration.reported(w.report())
	case step == "somebody confirms":
		w.mu.Lock()
		w.confirmed++
		w.used[w.current] = true
		w.mu.Unlock()
		w.joins("somebody")
	case step == "somebody confirms unheard":
		// The app slept, so the node's own word of it never came.
		w.mu.Lock()
		w.confirmed++
		w.used[w.current] = true
		w.keys++
		w.waits, w.account, w.key = false, "somebody", "nodekey:"+strings.Repeat("0a", 32)
		w.mu.Unlock()
	case step == "new address":
		w.mu.Lock()
		w.ask()
		w.mu.Unlock()
		w.app.registration.reported(w.report())
	case step == "address expires":
		w.mu.Lock()
		w.expired[w.current] = true
		w.mu.Unlock()
	case step == "switch off":
		w.mu.Lock()
		w.allow = ""
		w.mu.Unlock()
	case step == "server works":
		w.mu.Lock()
		w.server = ""
		w.mu.Unlock()
	case word == "wait":
		length, err := time.ParseDuration(rest)
		if err != nil {
			w.t.Fatal(err)
		}
		time.Sleep(length)
	case word == "clock":
		length, err := time.ParseDuration(strings.TrimPrefix(rest, "back "))
		if err != nil {
			w.t.Fatal(err)
		}
		w.mu.Lock()
		w.clock -= length
		w.mu.Unlock()
	default:
		w.t.Fatalf("no step %q", step)
	}
}

// settle lets everything come to rest, and the app start again when it ended.
func (w *world) settle() {
	synctest.Wait()
	w.mu.Lock()
	ended := w.ended
	w.mu.Unlock()
	if ended {
		w.start()
		synctest.Wait()
	}
}

func registrationCases(t *testing.T) []registrationCase {
	t.Helper()
	data, err := os.ReadFile("../../packages/shared/registration/phone-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var table struct {
		Registrations []registrationCase `json:"registrations"`
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	if err := decoder.Decode(&table); err != nil {
		t.Fatal(err)
	}
	if len(table.Registrations) == 0 {
		t.Fatal("no cases")
	}
	return table.Registrations
}

func TestRegistrationCases(t *testing.T) {
	defer func(before bool) { missingAllowed = before }(missingAllowed)
	missingAllowed = false
	for _, c := range registrationCases(t) {
		t.Run(c.Name, func(t *testing.T) { synctest.Test(t, func(t *testing.T) { runRegistrationCase(t, c) }) })
	}
}

func runRegistrationCase(t *testing.T, c registrationCase) {
	w := &world{
		t: t, log: &bytes.Buffer{}, dir: t.TempDir(), server: c.Server, during: map[string]string{}, allow: "true",
		used: map[string]bool{}, expired: map[string]bool{}, states: map[string]string{}, person: "first",
		sessions: map[string]string{}, codes: map[string]string{}, hadState: c.Node != "new",
	}
	if c.Switch != nil {
		w.allow = *c.Switch
	}
	if c.Node == "ran" {
		w.key = "nodekey:" + strings.Repeat("ab", 32)
	}
	w.start()
	synctest.Wait()
	if c.Session {
		w.signIn()
		synctest.Wait()
	}
	for step, event := range c.During {
		w.during[step] = event
	}
	for _, step := range c.Steps {
		w.do(step)
		w.settle()
	}

	if len(w.during) > 0 {
		t.Errorf("never came: %v", w.during)
	}
	if w.confirmed != c.Confirmed {
		t.Errorf("%d confirmations, not %d", w.confirmed, c.Confirmed)
	}
	if runs := w.key != ""; runs != c.Runs {
		t.Errorf("the node runs: %v", runs)
	}
	want := deviceEvent{Step: c.Step, Problem: c.Problem}
	if c.Runs {
		want = deviceEvent{
			Name: "lazurio-app-phone", Address: "100.64.0.7", Code: deviceCodeOf(w.key), Personal: c.Personal, AccountUnknown: c.AccountUnknown,
		}
	}
	if w.last != want {
		t.Errorf("the app hears %+v, not %+v", w.last, want)
	}
	if c.Account != "" && w.account != c.Account {
		t.Errorf("%q confirmed", w.account)
	}
	addresses := 0
	for _, opened := range w.opened {
		if strings.HasPrefix(opened, "https://"+testControl) {
			addresses++
		}
		if !strings.HasPrefix(opened, lazurioAuthIssuer) && registrationOf(opened, "https://"+testControl) == "" {
			t.Errorf("the window opens %s", opened)
		}
	}
	if addresses != c.Opened {
		t.Errorf("the device's address left the app %d times, not %d", addresses, c.Opened)
	}
	for _, request := range w.fromApp {
		if strings.HasPrefix(request, "GET "+confirmPath) {
			t.Error("the app loads the page of the confirmation")
		}
	}
	w.end()
	synctest.Wait()
	for _, secret := range []string{"secret-", "hskey-"} {
		if strings.Contains(w.log.String(), secret) {
			t.Errorf("the log holds a secret: %s", w.log)
		}
		_ = filepath.WalkDir(w.dir, func(path string, entry fs.DirEntry, _ error) error {
			if data, err := os.ReadFile(path); err == nil && !entry.IsDir() && bytes.Contains(data, []byte(secret)) { //nolint:gosec // The test's own.
				t.Errorf("%s holds a secret", path)
			}
			return nil
		})
	}
	if t.Failed() {
		t.Logf("requests %v\nlog %s", w.fromApp, w.log)
	}
}

func TestRegistrationAddresses(t *testing.T) {
	const control = "https://" + testControl
	id := "hskey-authreq-" + strings.Repeat("aB_-", 6)
	for _, address := range []string{control + "/register/" + id, control + ":443/register/" + id} {
		if registrationOf(address, control) != id || registrationOf(address, control+"/") != id {
			t.Errorf("%s is refused", address)
		}
	}
	for _, address := range []string{
		"", control, control + "/register/", control + "/auth/" + id, control + "/register/" + id + "/", control + "/register/" + id + "?",
		control + "/register/" + id + "#", control + "/register/" + id + "x", control + "/register/" + id[:len(id)-1],
		control + "/register/confirm/" + id, control + "//register/" + id, control + "/x/../register/" + id,
		control + "/register/%68" + id[1:], control + ":8443/register/" + id, "http://" + testControl + "/register/" + id,
		"https://person@" + testControl + "/register/" + id, control + ".example.com/register/" + id,
		"https://other.example.com/register/" + id,
	} {
		if registrationOf(address, control) != "" {
			t.Errorf("%s is taken", address)
		}
	}
	for _, server := range []string{"", "http://" + testControl, control + "/x", control + "?x", "https://person@" + testControl} {
		if registrationOf(control+"/register/"+id, server) != "" {
			t.Errorf("the control server %q is taken", server)
		}
	}
}

// Only the trial's own file takes a missing switch as allowed: the real app is built without its tag.
func TestRegistrationExceptionIsTheTrialsAlone(t *testing.T) {
	tags := builtWith(t)
	if missingAllowed != slices.Contains(tags, "lazurio_trial") {
		t.Errorf("a missing switch allows a registration: %v, built with %v", missingAllowed, tags)
	}
}

// builtWith are the build tags of this very test.
func builtWith(t *testing.T) []string {
	t.Helper()
	info, ok := debug.ReadBuildInfo()
	if !ok {
		t.Fatal("no information of the build")
	}
	for _, setting := range info.Settings {
		if setting.Key == "-tags" {
			return strings.Split(setting.Value, ",")
		}
	}
	return nil
}

func TestRegistrationSwitch(t *testing.T) {
	for value, allowed := range map[string]bool{"true": true, "false": false, `"true"`: false, "1": false, "null": false, "{}": false, "TRUE": false} {
		for _, missing := range []bool{true, false} {
			if registrationAllowed(json.RawMessage(value), missing) != allowed {
				t.Errorf("%s with missing %v", value, missing)
			}
		}
	}
	if registrationAllowed(nil, false) || !registrationAllowed(nil, true) {
		t.Error("a missing switch")
	}
}

// The code is the one the desktop app and the Admin's page show (docs/adr/0011, point 7).
func TestDeviceCode(t *testing.T) {
	// The shared example of every side: a key of 32 bytes 0x01.
	if code := deviceCodeOf("nodekey:" + strings.Repeat("01", 32)); code != "59BH-A1AX" {
		t.Errorf("code %q", code)
	}
	for _, key := range []string{
		"", "nodekey:", "nodekey:" + strings.Repeat("01", 31), "nodekey:" + strings.Repeat("01", 33), "NODEKEY:" + strings.Repeat("01", 32),
		"mkey:" + strings.Repeat("01", 32), "nodekey:" + strings.Repeat("0A", 32), "nodekey:" + strings.Repeat("01", 32) + "\n",
	} {
		if deviceCodeOf(key) != "" {
			t.Errorf("%q has a code", key)
		}
	}
}

func TestRegistrationStoreIsEmptyAfterUse(t *testing.T) {
	store := newRegistrationStore(http.DefaultTransport)
	auth, _ := url.Parse(lazurioAuthIssuer + "/")
	store.client.Jar.SetCookies(auth, []*http.Cookie{{Name: "KEYCLOAK_IDENTITY", Value: "secret"}}) //nolint:gosec // Never sent.
	jar := store.client.Jar
	if len(jar.Cookies(auth)) != 1 {
		t.Fatal("the store keeps nothing")
	}
	other := newRegistrationStore(http.DefaultTransport)
	if len(other.client.Jar.Cookies(auth)) != 0 {
		t.Error("two registrations share their cookies")
	}
	store.clear()
	if store.client != nil || store.confirms != nil {
		t.Error("the store keeps its cookies")
	}
}
