package testnet

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
	"tailscale.com/util/set"
)

// The control server's page of a device, as Headscale has it: /register/<id>, Lazurio Auth, the
// callback, and a confirmation tied to the browser by a cookie. The test's control server knows only
// addresses of its own (/auth/<hex>), so they change their form on the way to a node and back.

const confirmCookie = "headscale_register_confirm"

var (
	ownAddress        = regexp.MustCompile(`https://[^"/]+(/auth/[0-9a-f]+)`)
	registrationPath  = regexp.MustCompile(`/register/(hskey-authreq-[A-Za-z0-9_-]{24})`)
	alreadyTranslated = "X-Test-Translated"
)

// Registrations is what the control server knows of the devices that want in, and what goes wrong on
// their way.
type Registrations struct {
	mu        sync.Mutex
	paths     map[string]string // an id: the test control server's own path
	used      map[string]bool
	attempts  map[string]string // the state of a sign-in: the id
	people    map[string]string // the id: who signed in for it
	confirmed []Confirmation

	// held stops the app's way at the callback until it is closed.
	held chan struct{}
	// loses drops the answer to the next confirmation, after it counted.
	loses bool

	// How many times a browser asked for a page of a device, and the app came back from its sign-in.
	browser, atCallback atomic.Int64
}

// Confirmation is one that reached the control server.
type Confirmation struct {
	ByApp  bool // and not by a browser
	Person string
}

// Change changes how the control server behaves from now on.
func (r *Registrations) Change(change func(*Registrations)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	change(r)
}

// Confirmed lists the confirmations so far.
func (r *Registrations) Confirmed() []Confirmation {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]Confirmation(nil), r.confirmed...)
}

// translate answers a node's request to register with addresses of Headscale's form.
func (o *Organization) translate(r *http.Request) (status int, retryAfter, answer string) {
	if r.URL.Path != "/machine/register" || r.Header.Get(alreadyTranslated) != "" {
		return 0, "", ""
	}
	o.Registrations.mu.Lock()
	paths := o.Registrations.paths
	o.Registrations.mu.Unlock()
	body, _ := io.ReadAll(r.Body)
	asked := registrationPath.ReplaceAllStringFunc(string(body), func(path string) string {
		o.Registrations.mu.Lock()
		defer o.Registrations.mu.Unlock()
		return paths[strings.TrimPrefix(path, "/register/")]
	})
	inner := r.Clone(r.Context())
	inner.Header.Set(alreadyTranslated, "yes")
	inner.Body = io.NopCloser(strings.NewReader(asked))
	recorder := httptest.NewRecorder()
	o.Control.ServeHTTP(recorder, inner)
	return http.StatusOK, "", ownAddress.ReplaceAllStringFunc(recorder.Body.String(), func(address string) string {
		path := ownAddress.FindStringSubmatch(address)[1]
		sum := sha256.Sum256([]byte(path))
		id := "hskey-authreq-" + base64.RawURLEncoding.EncodeToString(sum[:18])
		o.Registrations.mu.Lock()
		paths[id] = path
		o.Registrations.mu.Unlock()
		return "https://" + o.controlHost + "/register/" + id
	})
}

// completes lets the node of the registration in.
func (o *Organization) completes(address string) bool {
	found := registrationPath.FindStringSubmatch(address)
	if found == nil {
		return false
	}
	o.Registrations.mu.Lock()
	path := o.Registrations.paths[found[1]]
	o.Registrations.mu.Unlock()
	return path != "" && o.Control.CompleteAuth(path)
}

// serveRegistration answers the control server's addresses for a person or an app, and tells whether
// this was one.
func (o *Organization) serveRegistration(w http.ResponseWriter, r *http.Request) bool {
	known := o.Registrations
	byApp := strings.HasPrefix(r.UserAgent(), "Go-http-client/")
	id := strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, "/register/"), "confirm/")
	confirmPath := "/register/confirm/" + id
	if !byApp && strings.HasPrefix(r.URL.Path, "/register/") {
		known.browser.Add(1)
	}
	switch {
	case r.URL.Path == "/oidc/callback":
		known.mu.Lock()
		held := known.held
		known.mu.Unlock()
		if held != nil && byApp {
			known.atCallback.Add(1)
			select {
			case <-held:
			case <-r.Context().Done():
				return true
			}
		}
		state := r.URL.Query().Get("state")
		cookie, err := r.Cookie("headscale_state")
		person := o.world.Sites.Auth.signsIn(r.URL.Query().Get("code"))
		known.mu.Lock()
		defer known.mu.Unlock()
		id := known.attempts[state]
		if err != nil || cookie.Value != state || id == "" || person == "" {
			http.Error(w, "no sign-in", http.StatusBadRequest)
			return true
		}
		known.people[id] = person
		http.SetCookie(w, &http.Cookie{
			Name: confirmCookie, Value: secretOf(id), Path: "/register/confirm/" + id, Secure: true, HttpOnly: true,
			SameSite: http.SameSiteStrictMode,
		})
		http.Redirect(w, r, "/register/confirm/"+id, http.StatusSeeOther)
	case r.URL.Path == confirmPath && r.Method == http.MethodGet:
		// The person says that this device is meant. Here the page does it for them.
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		//nolint:gosec // The test's own page, and the value a sum of its address.
		_, _ = fmt.Fprintf(w, `<!doctype html><title>This device</title><form method="POST">
<input type="hidden" name="%s" value="%s"><button>This device is mine</button></form>
<script>setTimeout(() => document.forms[0].submit(), 500)</script>`, confirmCookie, secretOf(id))
	case r.URL.Path == confirmPath && r.Method == http.MethodPost:
		cookie, err := r.Cookie(confirmCookie)
		if err != nil || cookie.Value != secretOf(id) || r.PostFormValue(confirmCookie) != secretOf(id) {
			http.Error(w, "not this browser", http.StatusForbidden)
			return true
		}
		known.mu.Lock()
		used, loses := known.used[id], known.loses
		known.used[id], known.loses = true, false
		known.confirmed = append(known.confirmed, Confirmation{ByApp: byApp, Person: known.people[id]})
		known.mu.Unlock()
		if used {
			http.Error(w, "used", http.StatusGone)
			return true
		}
		// A new key gets a new time from a real control server; this one would copy the old key's.
		o.setPhoneExpiry(time.Time{})
		if o.completes("/register/" + id) {
			o.SignIns.Add(1)
		}
		if loses {
			panic(http.ErrAbortHandler)
		}
		_, _ = fmt.Fprint(w, "signed in")
	case registrationPath.FindString(r.URL.Path) == r.URL.Path && r.Method == http.MethodGet:
		known.mu.Lock()
		defer known.mu.Unlock()
		if known.paths[id] == "" || known.used[id] {
			http.Error(w, "gone", http.StatusGone)
			return true
		}
		state := random()
		known.attempts[state] = id
		http.SetCookie(w, &http.Cookie{Name: "headscale_state", Value: state, Path: "/oidc/callback", Secure: true, HttpOnly: true})
		http.Redirect(w, r, signInAt("headscale", "https://"+o.controlHost+"/oidc/callback", state), http.StatusFound)
	default:
		return false
	}
	return true
}

func secretOf(id string) string {
	sum := sha256.Sum256([]byte("confirm " + id))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// signsIn takes the code of a sign-in at the control server and gives who the person is.
func (a *Auth) signsIn(code string) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	given := a.codes[code]
	delete(a.codes, code)
	return a.sessions[given.session]
}

// networks answers which networks the person is in, and whether the app may register its device.
func (a *Auth) networks(w http.ResponseWriter, r *http.Request) {
	session, narrow := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer list-")
	if r.Method != http.MethodGet || r.URL.RawQuery != "" || r.Header.Get("Origin") != "" || !narrow {
		a.problem("the read of the networks breaks its contract: %s %s", r.Method, r.URL.RequestURI())
	}
	if a.listless {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	if a.sessions[session] == "" {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	allowed := ""
	if a.registers != "" {
		allowed = `, "appRegistration": ` + a.registers
	}
	domains, known := a.networksOf[a.sessions[session]]
	if !known {
		domains = []string{domain}
	}
	entries := make([]string, 0, len(domains))
	for _, domain := range domains {
		name, _, _ := strings.Cut(domain, ".")
		entries = append(entries, fmt.Sprintf(
			`{"tailnet": %q, "controlUrl": "https://headscale.%s", "organizations": [], "domains": [%q]}`, name, domain, domain))
	}
	_, _ = fmt.Fprintf(w, `{"schema": "lazurio.network-directory.v1", "networks": [%s]%s}`, strings.Join(entries, ","), allowed)
}

// phoneNode is the phone as the control server knows it, or nil. Of the devices the tests left behind
// the newest is the one that runs.
func (o *Organization) phoneNode() *tailcfg.Node {
	var newest *tailcfg.Node
	for _, node := range o.Control.AllNodes() {
		if node.Hostinfo.Valid() && node.Hostinfo.Hostname() != environmentName && (newest == nil || node.ID > newest.ID) {
			newest = node
		}
	}
	return newest
}

// RemovePhone makes the control server forget the phone, as an Admin does who removes it. The test's
// control server has no such function, so this reaches for its maps. Only while the app is closed.
func (o *Organization) RemovePhone() {
	node := o.phoneNode()
	if node == nil {
		return
	}
	server := reflect.ValueOf(o.Control).Elem()
	field := func(name string) reflect.Value {
		found := server.FieldByName(name)
		return reflect.NewAt(found.Type(), unsafe.Pointer(found.UnsafeAddr())).Elem() //nolint:gosec // A test's own server.
	}
	lock := field("mu").Addr().Interface().(sync.Locker)
	lock.Lock()
	defer lock.Unlock()
	delete(field("nodes").Interface().(map[key.NodePublic]*tailcfg.Node), node.Key)
	field("nodeKeyAuthed").Interface().(set.Set[key.NodePublic]).Delete(node.Key)
}

// codeOf is the code an Admin compares (docs/adr/0011, point 7), written here once more on purpose.
func codeOf(node *tailcfg.Node) string {
	const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
	raw, _ := hex.DecodeString(strings.TrimPrefix(node.Key.String(), "nodekey:"))
	sum := sha256.Sum256(append([]byte("lazurio-device-code-v1:"), raw...))
	bits := uint64(0)
	for _, one := range sum[:5] {
		bits = bits<<8 | uint64(one)
	}
	code := ""
	for i := 7; i >= 0; i-- {
		code += string(alphabet[bits>>(5*i)&31])
		if i == 4 {
			code += "-"
		}
	}
	return code
}

func newRegistrations() *Registrations {
	return &Registrations{
		paths: map[string]string{}, used: map[string]bool{}, attempts: map[string]string{}, people: map[string]string{},
	}
}
