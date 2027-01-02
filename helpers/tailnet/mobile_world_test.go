//go:build lazurio_mobile

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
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
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	tailnetv1 "github.com/Lazurio/lazurio-app/helpers/tailnet/gen/lazurio/app/tailnet/v1"
)

// testNetwork is the network of a case that has one.
const testNetwork = "example-org"

// world plays the control servers, Lazurio Auth, the phone's clock, its nodes and the app, all in
// memory, so that hours pass in no time. A control server answers as Headscale does (Machines,
// workloads/conglomerate-host/proofs/app-registration.ts).
type world struct {
	t   *testing.T
	log *bytes.Buffer
	dir string

	mu     sync.Mutex
	server string // what a server does wrong
	during map[string]string
	allow  string // the value of the switch, "" without it

	// The control servers. A device is its identity, which its folder on the phone keeps.
	asked     int
	used      map[string]bool   // registrations by their id
	expired   map[string]bool   // the same
	states    map[string]string // the state cookie of a sign-in: the id it is for
	keys      int
	joined    map[string]string // the devices that are in: their node keys
	confirmed []confirmation

	// Lazurio Auth.
	person   string
	lists    map[string][]string // the networks of each person
	sessions map[string]string   // refresh token or cookie: the person
	codes    map[string]string
	nonce    string

	// The phone.
	clock   time.Duration
	devices map[string]*fakeNode // the nodes that run
	starts  []string             // every start of a node
	// The keys of the nodes' states so far.
	nodeKeys []string
	app      *signIn
	end      context.CancelFunc
	ended    bool
	away     bool
	last     networksEvent
	heard    []networksEvent
	notices  []string // the networks the person was told of
	opened   []string
	closed   int
	fromApp  []string // the requests to control servers
}

type confirmation struct{ network, person string }

// fakeNode is the library's node of one network; it is the registrationNode as well.
type fakeNode struct {
	w        *world
	network  string
	control  string // the label of its control server
	identity string
	current  string // the id of its newest registration
	address  string // what it says of its sign-in, "" when it lost it
}

func newWorld(t *testing.T) *world {
	return &world{
		t: t, log: &bytes.Buffer{}, dir: t.TempDir(), during: map[string]string{}, allow: "true",
		used: map[string]bool{}, expired: map[string]bool{}, states: map[string]string{}, joined: map[string]string{},
		person: "first", lists: map[string][]string{}, sessions: map[string]string{}, codes: map[string]string{},
		devices: map[string]*fakeNode{},
	}
}

func controlOf(network string) string { return "https://headscale." + network + ".lazurio.io" }

func accountOf(person string) string {
	sum := sha256.Sum256([]byte(lazurioAuthIssuer + "\n" + person))
	return hex.EncodeToString(sum[:])
}

func (w *world) library() string { return filepath.Join(w.dir, "library") }

// before leaves on the phone what an earlier run of the app would: whose networks they are, their
// devices, in their networks or not, and the session.
func (w *world) before(person string, list []string, in, signedIn bool) {
	w.t.Helper()
	saved := savedNetworks{Owner: accountOf(person), Listed: true, Keys: map[string][]byte{}}
	earlier := newSignIn(w.library(), w, slog.New(slog.DiscardHandler))
	earlier.open(appKey)
	account := filepath.Join(w.library(), networksDirectory, saved.Owner[:16])
	for i, name := range list {
		network := listedNetwork{Tailnet: name, ControlURL: controlOf(name), Domains: []string{name + ".lazurio.io"}}
		saved.Networks = append(saved.Networks, network)
		folder := nodeFolder(network)
		saved.Keys[folder] = bytes.Repeat([]byte{byte(i + 1)}, stateKeySize)
		w.leaveDevice(filepath.Join(account, folder), saved.Keys[folder], "earlier-"+name, in)
	}
	data, _ := json.Marshal(saved)
	if err := earlier.store.WriteState(networksKey, data); err != nil {
		w.t.Fatal(err)
	}
	kept := session{Account: saved.Owner}
	if signedIn {
		kept.RefreshToken = "secret-refresh-" + person
		w.sessions[kept.RefreshToken] = person
	}
	if err := earlier.keep(kept); err != nil {
		w.t.Fatal(err)
	}
}

func (w *world) leaveDevice(folder string, key []byte, identity string, in bool) {
	w.t.Helper()
	if err := os.MkdirAll(folder, 0o700); err != nil {
		w.t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folder, "device"), []byte(hex.EncodeToString(key)+" "+identity), 0o600); err != nil {
		w.t.Fatal(err)
	}
	if in {
		w.keys++
		w.joined[identity] = w.nodeKey()
	}
}

// appKey is the key the Keychain or the Keystore keeps.
var appKey = bytes.Repeat([]byte{7}, stateKeySize)

func (w *world) nodeKey() string {
	return "nodekey:" + hex.EncodeToString(bytes.Repeat([]byte{byte(w.keys)}, 32)) //nolint:gosec // A small number.
}

// The nodes, as the library starts and stops them (nodeHost).

func (w *world) startNode(network listedNetwork, hostname, folder string, key []byte) (registrationNode, func(), bool, error) {
	if hostname != "lazurio-app-phone" {
		w.t.Errorf("a node is named %q", hostname)
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.devices[network.Tailnet] != nil {
		w.t.Errorf("the node of %s runs twice", network.Tailnet)
	}
	for _, other := range w.devices {
		if other.network == network.Tailnet {
			w.t.Errorf("two nodes of %s", network.Tailnet)
		}
	}
	if w.server == "node does not start" {
		return nil, nil, false, errors.New("no node")
	}
	file := filepath.Join(folder, "device")
	kept, err := os.ReadFile(file) //nolint:gosec // The test's own.
	hadNone := errors.Is(err, fs.ErrNotExist)
	if hadNone {
		kept = []byte(fmt.Sprintf("%s device-%d", hex.EncodeToString(key), len(w.starts)))
		_ = os.MkdirAll(folder, 0o700)
		_ = os.WriteFile(file, kept, 0o600)
	}
	sealedWith, identity, _ := strings.Cut(string(kept), " ")
	if sealedWith != hex.EncodeToString(key) {
		return nil, nil, false, errStateUnreadable
	}
	if hadNone && slices.Contains(w.nodeKeys, sealedWith) {
		w.t.Error("another device has the key of one before")
	}
	w.nodeKeys = append(w.nodeKeys, sealedWith)
	control := strings.TrimSuffix(strings.TrimPrefix(network.ControlURL, "https://headscale."), ".lazurio.io")
	node := &fakeNode{w: w, network: network.Tailnet, control: control, identity: identity}
	w.devices[network.Tailnet] = node
	w.starts = append(w.starts, network.Tailnet)
	if w.joined[identity] == "" {
		node.ask()
	}
	return node, func() { w.say(node) }, hadNone, nil
}

type worldHost struct{ *world }

func (h worldHost) start(network listedNetwork, hostname, folder string, key []byte) (registrationNode, func(), bool, error) {
	return h.startNode(network, hostname, folder, key)
}

func (h worldHost) lead([]listedNetwork) {}

func (h worldHost) stop(tailnet string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.devices, tailnet)
	return true
}

// say has the app hear what the node says of itself, if it still runs.
func (w *world) say(node *fakeNode) {
	w.mu.Lock()
	app, runs := w.app, w.devices[node.network] == node && !w.ended
	state := node.state()
	w.mu.Unlock()
	if runs {
		state.Tailnet = node.network
		app.networks.reported(state)
	}
}

// state is what the node is at; the caller holds mu.
func (d *fakeNode) state() *tailnetv1.NodeState {
	if key := d.w.joined[d.identity]; key != "" {
		return &tailnetv1.NodeState{State: &tailnetv1.NodeState_Running{Running: &tailnetv1.Running{
			Addresses: []string{"fd7a::1", "100.64.0.7"}, Name: "lazurio-app-phone", NodeKey: key,
		}}}
	}
	return needsLogin(d.address)
}

func (d *fakeNode) look(context.Context) (*tailnetv1.NodeState, error) {
	d.w.mu.Lock()
	defer d.w.mu.Unlock()
	return d.state(), nil
}

func (d *fakeNode) requestLogin(context.Context) error {
	w := d.w
	w.mu.Lock()
	waits := w.joined[d.identity] == ""
	if waits && w.server != "no new address" && (d.address == "" || w.expired[d.current]) {
		d.ask()
	}
	w.mu.Unlock()
	if !waits {
		return errNoSignInWaits
	}
	w.say(d)
	return nil
}

// ask gives the node a new registration; the caller holds mu.
func (d *fakeNode) ask() {
	w := d.w
	w.asked++
	d.current = fmt.Sprintf("hskey-authreq-%024d", w.asked)
	switch d.address = controlOf(d.control) + registerPath + d.current; w.server {
	case "address /auth/":
		d.address = controlOf(d.control) + "/auth/" + d.current
	case "address of another host":
		d.address = "https://other.example.com" + registerPath + d.current
	case "address with a query":
		d.address += "?next=1"
	}
}

// nodeAt is the node that belongs to the control server; the caller holds mu.
func (w *world) nodeAt(control string) *fakeNode {
	for _, node := range w.devices {
		if node.control == control {
			return node
		}
	}
	return nil
}

// joins lets the node in.
func (w *world) joins(node *fakeNode) {
	w.mu.Lock()
	w.keys++
	w.joined[node.identity] = w.nodeKey()
	w.mu.Unlock()
	w.say(node)
}

// RoundTrip is the whole internet of the phone.
func (w *world) RoundTrip(request *http.Request) (*http.Response, error) {
	if err := request.Context().Err(); err != nil {
		return nil, err
	}
	recorder := httptest.NewRecorder()
	step := ""
	var after func()
	lost := false
	label, control := strings.CutPrefix(request.URL.Host, "headscale.")
	label, ours := strings.CutSuffix(label, ".lazurio.io")
	switch {
	case control && ours:
		step, after, lost = w.control(recorder, request, label)
	case request.URL.Host == testAuth:
		step, lost = w.auth(recorder, request)
	default:
		w.t.Errorf("the app asks %s", request.URL.Host)
		return nil, errors.New("no such host")
	}
	w.mu.Lock()
	event := ""
	for _, name := range []string{step, step + " " + label} {
		if found, ok := w.during[name]; ok {
			event = found
			delete(w.during, name)
		}
	}
	w.mu.Unlock()
	switch event {
	case "":
	case "open in the browser":
		// It waits for the walk that waits for this very answer.
		go w.do(event) //nolint:gosec,staticcheck // It ends with the test.
		for spent := false; !spent; runtime.Gosched() {
			registration := w.app.networks.registrationOf(testNetwork)
			registration.mu.Lock()
			spent = registration.spent
			registration.mu.Unlock()
		}
	default:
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

func (w *world) control(answer http.ResponseWriter, r *http.Request, network string) (step string, after func(), lost bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.fromApp = append(w.fromApp, r.Method+" "+network+" "+r.URL.Path)
	for _, cookie := range r.Cookies() {
		if cookie.Name == "KEYCLOAK_IDENTITY" || !strings.Contains(cookie.Value, network) {
			w.t.Errorf("the control server of %s gets the cookie %s", network, cookie.Name)
		}
	}
	if w.away {
		w.t.Errorf("the app asks the control server for %s while it is away", r.URL.Path)
	}
	if w.server == "control server down" || w.server == "control server down "+network {
		return "", nil, true
	}
	node := w.nodeAt(network)
	switch id, confirms := strings.CutPrefix(r.URL.Path, confirmPath); {
	case confirms:
		w.confirmed = append(w.confirmed, confirmation{network, w.sessions["confirming"]})
		if w.server == "confirmation lost before it counts" {
			return "confirmation", nil, true
		}
		cookie, err := r.Cookie(confirmCookie)
		if r.Method != http.MethodPost || err != nil || cookie.Value != r.PostFormValue(confirmCookie) || cookie.Value != "secret-of-"+network+id {
			w.t.Errorf("the confirmation is %s with %v", r.Method, err)
			answer.WriteHeader(http.StatusForbidden)
			return "confirmation", nil, false
		}
		if w.used[id] {
			answer.WriteHeader(http.StatusGone)
			return "confirmation", nil, false
		}
		w.used[id] = true
		if w.server != "confirmation counts for nothing" && node != nil && id == node.current {
			after = func() { w.joins(node) }
		}
		answer.WriteHeader(http.StatusOK)
		return "confirmation", after, w.server == "confirmation lost after it counts"
	case r.URL.Path == callbackPath:
		w.callback(answer, r, network)
		return "callback", nil, false
	}
	id := strings.TrimPrefix(r.URL.Path, registerPath)
	if w.used[id] || w.expired[id] {
		answer.WriteHeader(http.StatusGone)
		return "register", nil, false
	}
	state := "secret-state-" + network + id
	w.states[state] = id
	query := url.Values{
		"client_id": {"tailnet-" + network}, "redirect_uri": {controlOf(network) + callbackPath},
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

func (w *world) callback(answer http.ResponseWriter, r *http.Request, network string) {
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
		Name: confirmCookie, Value: "secret-of-" + network + id, Path: confirmPath + id, Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode,
	}
	to := confirmPath + id
	switch w.server {
	case "callback: another id":
		to = confirmPath + "hskey-authreq-" + strings.Repeat("9", 24)
	case "cookie: for the domain":
		cookie.Domain = "example-org.lazurio.io"
	case "cookie: another path":
		cookie.Path = "/register"
	}
	if w.server != "cookie: none" {
		http.SetCookie(answer, &cookie)
	}
	if w.server == "cookie: twice" {
		cookie.Value = "secret-other-" + network
		http.SetCookie(answer, &cookie)
	}
	http.Redirect(answer, r, to, http.StatusSeeOther)
}

func (w *world) auth(answer http.ResponseWriter, r *http.Request) (step string, lost bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if _, err := r.Cookie(confirmCookie); err == nil {
		w.t.Error("Lazurio Auth gets a cookie of a control server")
	}
	person := func(scope string) string {
		token, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer secret-access-"+scope+"-")
		return w.sessions[token]
	}
	reply := func(status int, value any) {
		answer.WriteHeader(status)
		_ = json.NewEncoder(answer).Encode(value)
	}
	if w.server == "Auth down" {
		return "", true
	}
	switch strings.TrimPrefix(r.URL.Path, "/realms/workspace") {
	case "/.well-known/openid-configuration":
		reply(http.StatusOK, map[string]any{"scopes_supported": []string{"openid", handOverScope, directoryScope}})
		return "discovery", false
	case "/protocol/openid-connect/token":
		w.token(r, reply)
		return "token", false
	case "/lazurio-network-directory/networks":
		if w.away {
			w.t.Error("the app reads the networks while it is away")
		}
		reader := person(directoryScope)
		switch {
		case w.server == "no list":
			reply(http.StatusServiceUnavailable, map[string]string{"error": "network_directory_unavailable"})
		case reader == "" || r.Method != http.MethodGet || r.URL.RawQuery != "":
			reply(http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
		default:
			_, _ = answer.Write(w.list(reader))
		}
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
	if !strings.HasPrefix(asked.Get("redirect_uri"), "https://headscale.") || !strings.HasSuffix(asked.Get("redirect_uri"), ".lazurio.io"+callbackPath) {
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

// list is the person's networks. An entry is a name, or a whole entry of Lazurio Auth's answer.
func (w *world) list(person string) []byte {
	entries := make([]string, 0, len(w.lists[person]))
	for _, name := range w.lists[person] {
		if !strings.HasPrefix(name, "{") {
			name = fmt.Sprintf(`{"tailnet": %q, "controlUrl": %q, "organizations": [], "domains": [%q]}`, name, controlOf(name), name+".lazurio.io")
		}
		entries = append(entries, name)
	}
	networks, personal := strings.Join(entries, ","), ""
	if w.server == "personal network" {
		networks, personal = "", `, "personalNetworks": [`+networks+`]`
	}
	allow := ""
	if w.allow != "" {
		allow = `, "appRegistration": ` + w.allow
	}
	// A name in another case is another name.
	return []byte(`{"schema": "lazurio.network-directory.v1", "networks": [` + networks + `]` + personal + allow + `, "AppRegistration": true}`)
}

// Write takes what the library says to the app.
func (w *world) Write(line []byte) (int, error) {
	var event libraryEvent
	if err := json.Unmarshal(line, &event); err != nil {
		w.t.Errorf("%s: %v", line, err)
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if event.Networks != nil {
		w.last = *event.Networks
		w.heard = append(w.heard, *event.Networks)
	}
	if event.Joined != "" {
		w.notices = append(w.notices, event.Joined)
	}
	if event.Open != "" {
		w.opened = append(w.opened, event.Open)
	}
	if event.Close {
		w.closed++
	}
	return len(line), nil
}

// device is what the app shows of this device in the network, or of the way to it.
func (w *world) device(network string) deviceEvent {
	w.mu.Lock()
	defer w.mu.Unlock()
	switch {
	case w.last.SignedOut:
		return deviceEvent{Step: stepSignIn}
	case !w.last.Listed && w.last.Problem != "":
		return deviceEvent{Step: stepFailed, Problem: w.last.Problem}
	case !w.last.Listed:
		return deviceEvent{Step: stepConnecting}
	}
	for _, one := range w.last.Networks {
		if one.Name == network && one.Device != nil {
			return *one.Device
		}
	}
	return deviceEvent{}
}

// keyOf is the key of the network's node that runs and is in.
func (w *world) keyOf(network string) string {
	w.mu.Lock()
	defer w.mu.Unlock()
	if node := w.devices[network]; node != nil {
		return w.joined[node.identity]
	}
	return ""
}

// addressesOut counts the addresses of devices the system's window was sent to, and checks them.
func (w *world) addressesOut() int {
	addresses := 0
	for _, opened := range w.opened {
		if strings.HasPrefix(opened, lazurioAuthIssuer+"/") {
			continue
		}
		addresses++
		if !strings.Contains(opened, ".lazurio.io"+registerPath) {
			w.t.Errorf("the window opens %s", opened)
		}
	}
	return addresses
}

// start is a start of the app: nothing of the memory is left.
func (w *world) start() {
	ctx, cancel := context.WithCancel(context.Background())
	person := newSignIn(w.library(), w, slog.New(slog.NewTextHandler(w.log, &slog.HandlerOptions{Level: slog.LevelDebug})))
	person.port, person.http.Transport = 4711, w
	account := person.networks
	account.host = worldHost{w}
	account.now = func() time.Time {
		w.mu.Lock()
		defer w.mu.Unlock()
		return time.Now().Add(w.clock).Round(0)
	}
	w.mu.Lock()
	w.app, w.end, w.ended, w.away, w.last = person, cancel, false, false, networksEvent{}
	clear(w.devices)
	w.mu.Unlock()
	go account.follow(ctx)
	account.open(appKey, "lazurio-app-phone", filepath.Join(w.dir, "node"))
}

// signIn is the person's sign-in in the system's window, as the app hears of its return.
func (w *world) signIn() {
	w.app.start(context.Background())
	w.mu.Lock()
	if len(w.opened) == 0 || !strings.HasPrefix(w.opened[len(w.opened)-1], lazurioAuthIssuer) {
		w.mu.Unlock()
		return // Lazurio Auth does not answer.
	}
	opened, _ := url.Parse(w.opened[len(w.opened)-1])
	w.nonce = opened.Query().Get("nonce")
	w.mu.Unlock()
	back, _ := url.Parse(opened.Query().Get("redirect_uri"))
	request := httptest.NewRequest(http.MethodGet, back.Path+"?"+url.Values{"code": {"secret-code"}, "state": {opened.Query().Get("state")}}.Encode(), nil)
	request.Host = back.Host
	recorder := httptest.NewRecorder()
	if !w.app.take(recorder, request) {
		w.t.Fatal("the return is not taken")
	}
	if to := recorder.Header().Get("Location"); to != "" {
		w.t.Errorf("the window goes on to %s", to)
	}
}

// do does a step. One about a network may name it at its end.
func (w *world) do(step string) {
	w.t.Helper()
	network, whole := testNetwork, step
	if at := strings.LastIndex(step, " "); at > 0 && strings.HasSuffix(step, "-org") {
		step, network = step[:at], step[at+1:]
	}
	word, rest, _ := strings.Cut(step, " ")
	w.mu.Lock()
	node := w.devices[network]
	w.mu.Unlock()
	account := w.app.networks
	change := func(apply func()) {
		w.mu.Lock()
		defer w.mu.Unlock()
		apply()
	}
	switch {
	case step == "signIn":
		w.signIn()
	case step == "signIn as another":
		change(func() { w.person = "second" })
		w.signIn()
	case step == "session ends":
		change(func() { clear(w.sessions) })
	case step == "a page finds the session ended":
		change(func() { clear(w.sessions) })
		w.app.handOver(context.Background())
	case step == "tap":
		account.connect(context.Background())
	case step == "open in the browser":
		account.openNode(context.Background(), network)
	case step == "start over":
		account.again(network, true)
	case step == "left", step == "returned":
		change(func() { w.away = step == "left" })
		if step == "left" {
			account.left()
		} else {
			account.returned()
		}
	case step == "the Overview":
		account.readForPage()
	case step == "app ends":
		change(func() {
			w.end()
			w.ended = true
		})
	case step == "admin disconnects", step == "admin removes":
		change(func() {
			delete(w.joined, node.identity)
			node.address = ""
		})
		w.say(node)
	case step == "somebody confirms", step == "somebody confirms unheard":
		change(func() {
			w.confirmed = append(w.confirmed, confirmation{network, "somebody"})
			w.used[node.current] = true
			w.keys++
			w.joined[node.identity] = w.nodeKey()
		})
		// An app that slept never heard the node's own word of it.
		if step == "somebody confirms" {
			w.say(node)
		}
	case step == "new address":
		change(node.ask)
		w.say(node)
	case step == "address expires":
		change(func() { w.expired[node.current] = true })
	case step == "switch off":
		change(func() { w.allow = "" })
	case step == "server works":
		change(func() { w.server = "" })
	case word == "server:":
		change(func() { w.server = strings.TrimPrefix(whole, "server: ") })
	case step == "the account gets":
		change(func() { w.lists[w.person] = append(slices.Clone(w.lists[w.person]), network) })
	case step == "the account gets a wrong entry":
		change(func() {
			w.lists[w.person] = append(slices.Clone(w.lists[w.person]), `{"tailnet": "third-org", "controlUrl": "http://headscale.third-org.lazurio.io"}`)
		})
	case step == "the account loses":
		change(func() {
			w.lists[w.person] = slices.DeleteFunc(slices.Clone(w.lists[w.person]), func(name string) bool { return name == network })
		})
	case step == "the account has at another server":
		change(func() {
			w.lists[w.person] = []string{fmt.Sprintf(`{"tailnet": %q, "controlUrl": %q, "domains": [%q]}`, network, controlOf("moved-org"), network+".lazurio.io")}
		})
	case step == "try again":
		account.again(network, false)
	case step == "the end of an earlier session is heard":
		account.ended()
	case word == "wait":
		length, err := time.ParseDuration(rest)
		if err != nil {
			panic(err) // It may run beside the test.
		}
		time.Sleep(length)
	case word == "clock":
		length, err := time.ParseDuration(strings.TrimPrefix(rest, "back "))
		if err != nil {
			panic(err) // It may run beside the test.
		}
		change(func() { w.clock -= length })
	default:
		panic("no step " + step)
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

// finish ends the app and looks for what it must not leave.
func (w *world) finish() {
	w.t.Helper()
	for _, request := range w.fromApp {
		if strings.HasPrefix(request, "GET ") && strings.Contains(request, confirmPath) {
			w.t.Error("the app loads the page of a confirmation")
		}
	}
	w.end()
	synctest.Wait()
	for _, secret := range []string{"secret-", "hskey-", ".lazurio.io", "-org"} {
		if strings.Contains(w.log.String(), secret) {
			w.t.Errorf("the log holds %q: %s", secret, w.log)
		}
		if secret == "-org" {
			continue // The folder of a node is named after its network.
		}
		_ = filepath.WalkDir(w.dir, func(path string, entry fs.DirEntry, _ error) error {
			if data, err := os.ReadFile(path); err == nil && !entry.IsDir() && bytes.Contains(data, []byte(secret)) { //nolint:gosec // The test's own.
				w.t.Errorf("%s holds %q", path, secret)
			}
			return nil
		})
	}
	if w.t.Failed() {
		w.t.Logf("the app hears %+v\nrequests %v\nlog %s", w.last, w.fromApp, w.log)
	}
}
