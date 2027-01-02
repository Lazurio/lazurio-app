//go:build lazurio_mobile

package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	tailnetv1 "github.com/Lazurio/lazurio-app/helpers/tailnet/gen/lazurio/app/tailnet/v1"
)

// The cases of packages/shared/integrations/sign-in-cases.json against a page, a service and an
// Environment in memory. Whatever is secret says so in its name, and no log and no file may hold it.

type integrationCases struct {
	HandOver  handOverCase `json:"handOver"`
	HandOvers []json.RawMessage
	Services  []struct {
		Name, URL string
		Opens     bool
	}
	Returns []struct {
		Name, Method, Host, Target string
		Answer                     map[string]string
	}
	SignIns []struct {
		Name               string
		EnvironmentIs      string
		Steps, Environment []string
		Opened, Closed     int
		Interrupted, Waits bool
	}
	Networks []struct {
		Name               string
		Lists              map[string]map[string][]string
		Steps, Environment []string
		Opened, Closed     int
		Interrupted, Waits bool
	}
}

type handOverCase struct {
	integrationAsked
	Name           string
	Account, Taken bool
}

func readIntegrationCases(t *testing.T) integrationCases {
	t.Helper()
	data, err := os.ReadFile("../../packages/shared/integrations/sign-in-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases integrationCases
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	return cases
}

const (
	secretState   = "secret-state"
	secretCode    = "secret-code"
	secretCookies = "gateway=secret-cookie"
)

// carrier is a phone with a signed-in person, and the Environment their page belongs to.
type carrier struct {
	t      *testing.T
	folder string
	log    *lockedBuffer
	server *httptest.Server

	*integrations
	given handOverCase
	taps  int
	// at are the Environments of the pages so far. With several networks the notes name the one a request came by.
	at      []string
	several bool
	end     context.CancelFunc

	// lists are the networks of each person with their zones, as Lazurio Auth answers.
	lists map[string]map[string][]string

	mu           sync.Mutex
	is           string // what the Environment is like
	offline      bool
	lost         int           // connections that failed without a network
	late         time.Duration // how far the phone's clock is ahead
	asked        []string
	finished     []map[string]string
	returnTo     string
	opened       []string
	said         []string
	closed       int
	windowDone   int // closed for a device's page
	goesOn       int
	interrupted  bool
	set          []string
	earlyAnswers int
	running      map[string][]string // the nodes and the zones led through them
	through      map[string]string   // a connection's own address: the network it goes through
	reads        int                 // of the list
}

// The networks of the cases that are not about them.
var oneOrganization = map[string]map[string][]string{"first": {
	"exampleorganization": {"exampleorganization.lazurio.io"}, "example-env": {"example-env.lazurio.io"},
}}

// toEnvironment leads the names of the networks whose nodes run to the test's server.
type toEnvironment struct {
	*carrier
	address string
}

func (e toEnvironment) DialerFor(host string) (DialFunc, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	through := ""
	for name, zones := range e.running {
		if slices.ContainsFunc(zones, func(zone string) bool { return within(host, zone) }) {
			through = name
		}
	}
	if through == "" {
		return nil, false
	}
	return func(ctx context.Context, network, _ string) (net.Conn, error) {
		e.mu.Lock()
		offline := e.offline || e.running[through] == nil
		if offline {
			e.lost++
		}
		e.mu.Unlock()
		if offline {
			return nil, errNoPeer
		}
		conn, err := (&net.Dialer{}).DialContext(ctx, network, e.address)
		if err == nil {
			e.mu.Lock()
			e.through[conn.LocalAddr().String()] = through
			e.mu.Unlock()
		}
		return conn, err
	}, true
}

// The nodes as the networks start and stop them (nodeHost). Each is in its network at once.

func (e toEnvironment) start(network listedNetwork, _, _ string, _ []byte) (registrationNode, func(), bool, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.running[network.Tailnet] = network.Domains
	node := joinedNode(network.Tailnet)
	reports := e.person.networks
	return node, func() { state, _ := node.look(context.Background()); reports.reported(state) }, false, nil
}

func (e toEnvironment) lead(networks []listedNetwork) {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, network := range networks {
		if e.running[network.Tailnet] != nil {
			e.running[network.Tailnet] = network.Domains
		}
	}
}

func (e toEnvironment) stop(tailnet string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	delete(e.running, tailnet)
	return true
}

type joinedNode string

func (n joinedNode) look(context.Context) (*tailnetv1.NodeState, error) {
	return &tailnetv1.NodeState{Tailnet: string(n), State: &tailnetv1.NodeState_Running{Running: &tailnetv1.Running{NodeKey: "nodekey:00"}}}, nil
}

func (joinedNode) requestLogin(context.Context) error { return errNoSignInWaits }

// RoundTrip is Lazurio Auth: a token for each scope, and the networks of whoever is signed in.
func (c *carrier) RoundTrip(request *http.Request) (*http.Response, error) {
	recorder := httptest.NewRecorder()
	c.mu.Lock()
	defer c.mu.Unlock()
	if strings.HasSuffix(request.URL.Path, "/token") {
		_ = request.ParseForm()
		refresh := request.PostFormValue("refresh_token")
		_ = json.NewEncoder(recorder).Encode(map[string]string{"access_token": refresh, "refresh_token": refresh})
		return recorder.Result(), nil
	}
	person := "first"
	if request.Header.Get("Authorization") == "Bearer "+tokenOf("second") {
		person = "second"
	}
	listed := []map[string]any{}
	for name, zones := range c.lists[person] {
		listed = append(listed, map[string]any{"tailnet": name, "controlUrl": "https://headscale." + name + ".lazurio.io", "domains": zones})
	}
	c.reads++
	_ = json.NewEncoder(recorder).Encode(map[string]any{"schema": directorySchema, "networks": listed})
	return recorder.Result(), nil
}

func newCarrier(t *testing.T, given handOverCase, is string, lists map[string]map[string][]string) *carrier {
	t.Helper()
	c := &carrier{
		t: t, folder: t.TempDir(), log: &lockedBuffer{}, given: given, is: is, through: map[string]string{}, lists: lists,
	}
	c.given.Cookies = secretCookies
	c.server = httptest.NewTLSServer(http.HandlerFunc(c.environment))
	t.Cleanup(c.server.Close)
	c.start()
	t.Cleanup(func() {
		c.ends()
		if log := c.log.String(); strings.Contains(log, "secret-") || strings.Contains(log, strings.Repeat("1", 32)) {
			t.Errorf("the log holds a secret: %s", log)
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		for _, line := range c.said {
			if strings.Contains(line, secretCode) || strings.Contains(line, "secret-cookie") {
				t.Errorf("the app hears a secret: %s", line)
			}
		}
		if c.earlyAnswers > 0 {
			t.Error("the port took an answer before the service had the state")
		}
		c.nothingOnTheDisk()
	})
	return c
}

func (c *carrier) nothingOnTheDisk() {
	c.t.Helper()
	err := filepath.WalkDir(c.folder, func(path string, entry os.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		data, err := os.ReadFile(path) //nolint:gosec // The test's own folder.
		if bytes.Contains(data, []byte("secret-")) || bytes.Contains(data, []byte("session")) {
			c.t.Errorf("%s is readable", path)
		}
		return err
	})
	if err != nil {
		c.t.Error(err)
	}
}

// start begins a conversation of the app, whose session is sealed in its folder.
func (c *carrier) start() {
	c.t.Helper()
	read, write := io.Pipe()
	logger := slog.New(slog.NewTextHandler(c.log, &slog.HandlerOptions{Level: slog.LevelDebug}))
	person := newSignIn(c.folder, write, logger)
	person.http.Transport = c
	way := toEnvironment{c, c.server.Listener.Addr().String()}
	person.networks.host = way
	next := newIntegrations(person, way, logger)
	roots := x509.NewCertPool()
	roots.AddCert(c.server.Certificate())
	next.http.Transport.(*http.Transport).TLSClientConfig = &tls.Config{RootCAs: roots, ServerName: "example.com", MinVersion: tls.VersionTLS12}
	next.again = 20 * time.Millisecond
	next.now = func() time.Time {
		c.mu.Lock()
		defer c.mu.Unlock()
		return time.Now().Round(0).Add(c.late)
	}
	c.integrations = next
	c.mu.Lock()
	c.running = map[string][]string{}
	c.mu.Unlock()
	person.open(bytes.Repeat([]byte{7}, stateKeySize))
	if person.read().RefreshToken == "" {
		if err := person.keep(session{RefreshToken: tokenOf("first"), Account: accountNamed("first")}); err != nil {
			c.t.Fatal(err)
		}
	}
	ctx, end := context.WithCancel(context.Background())
	c.end = end
	go person.networks.follow(ctx)
	heard := make(chan struct{})
	go func() {
		defer close(heard)
		for lines := bufio.NewScanner(read); lines.Scan(); {
			c.hears(next, lines.Text())
		}
	}()
	c.t.Cleanup(func() { _ = write.Close(); <-heard })
	person.networks.open(appKey, "lazurio-app-phone", "")
	c.eventually("the networks run", func() bool { return c.runs("first") })
}

// runs tells whether the nodes of the person's networks run, and no others. The library has a network
// in its list a moment before its node, and until then no page of it could be tapped. The caller holds mu.
func (c *carrier) runs(person string) bool {
	return maps.EqualFunc(c.running, c.lists[person], slices.Equal)
}

// ends closes the conversation: the sign-in first, while the nodes still run.
func (c *carrier) ends() {
	c.close()
	c.end()
}

func accountNamed(person string) string { return strings.Repeat(person, 10) }

func tokenOf(subject string) string {
	claims, _ := json.Marshal(map[string]string{"sub": subject})
	return "e30." + base64.RawURLEncoding.EncodeToString(claims) + ".secret-sign"
}

// hears does what the app does with the library's word.
func (c *carrier) hears(from *integrations, line string) {
	var event libraryEvent
	if err := json.Unmarshal([]byte(line), &event); err != nil {
		c.t.Errorf("%s: %v", line, err)
	}
	said := event.Integration
	if said == nil {
		if event.Close {
			c.mu.Lock()
			c.windowDone++
			c.mu.Unlock()
		}
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.said = append(c.said, line)
	if said.Open != "" {
		c.opened = append(c.opened, said.Open)
	}
	if said.Close {
		c.closed++
	}
	if said.GoesOn {
		c.goesOn++
	}
	c.set = append(c.set, said.Cookies...)
	if said.Interrupted {
		c.interrupted = true
		if said.Environment != "" {
			go from.asked(integrationAsked{Interrupted: said.Environment, Cookies: secretCookies})
		}
	}
}

// environment answers as the Launchpad does (src/launchpad/app-return.ts in LazurioPlatform).
func (c *carrier) environment(w http.ResponseWriter, r *http.Request) {
	c.mu.Lock()
	environment := "https://" + r.Host
	known := slices.Contains(c.at, environment)
	through := c.through[r.RemoteAddr]
	c.mu.Unlock()
	if r.Method != http.MethodPost || !known || r.Header.Get("Origin") != environment ||
		r.Header.Get("Sec-Fetch-Site") != "same-origin" || r.Header.Get("Cookie") != secretCookies ||
		r.Header.Get("Content-Type") != "application/json" {
		c.t.Errorf("the Environment refuses %s %s%s with %v", r.Method, r.Host, r.URL, r.Header)
	}
	var body struct {
		Session string            `json:"session"`
		Port    int               `json:"port"`
		Subject string            `json:"subject"`
		Answer  map[string]string `json:"answer"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body.Session) != 32 {
		c.t.Errorf("the Environment cannot read %+v (%v)", body, err)
	}
	c.mu.Lock()
	is := c.is
	c.mu.Unlock()
	note := func(word string) {
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.several {
			word = through + " " + word
		}
		c.asked = append(c.asked, word)
	}
	switch r.URL.Path {
	case handOverPath + "/start":
		note("start")
		if body.Subject != lazurioAuthIssuer+"/first" {
			c.t.Errorf("the account is %q", body.Subject)
		}
		returnTo := fmt.Sprintf("http://localhost:%d/api/oauth/callback", body.Port)
		for _, early := range []string{"?state=" + secretState + "&code=early", "?code=early"} {
			if status, _ := visit(returnTo + early); status != http.StatusNotFound {
				c.mu.Lock()
				c.earlyAnswers++
				c.mu.Unlock()
			}
		}
		switch is {
		case "refusing":
			w.WriteHeader(http.StatusConflict)
			return
		case "redirecting":
			http.Redirect(w, r, "/oauth2/start", http.StatusFound)
			return
		}
		c.mu.Lock()
		c.returnTo = returnTo
		c.mu.Unlock()
		address := "https://service.example/authorize?" + url.Values{"redirect_uri": {returnTo}, "state": {secretState}}.Encode()
		if is == "misleading" {
			address = environment + "/?" + url.Values{"redirect_uri": {returnTo}, "state": {secretState}}.Encode()
		}
		w.Header().Add("Set-Cookie", "gateway=renewed; Path=/; Secure; HttpOnly")
		_ = json.NewEncoder(w).Encode(map[string]string{"url": address, "state": secretState})
	case handOverPath + "/finish":
		kind := "code"
		if body.Answer["error"] != "" {
			kind = "error"
		}
		note("finish " + kind)
		c.mu.Lock()
		c.finished = append(c.finished, body.Answer)
		c.mu.Unlock()
		switch is {
		case "slow":
			time.Sleep(300 * time.Millisecond)
		case "deaf":
			w.WriteHeader(http.StatusConflict)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"kind": "connected"})
	case "/api/integrations/cancel":
		note("cancel")
		_ = json.NewEncoder(w).Encode(map[string]string{"kind": "cancelled"})
	default:
		c.t.Errorf("the Environment is asked for %s", r.URL)
	}
}

// visit is the person's browser, which comes back from the service.
func visit(address string) (int, string) {
	response, err := (&http.Client{Transport: &http.Transport{DisableKeepAlives: true}, Timeout: 5 * time.Second}).Get(address)
	if err != nil {
		return 0, ""
	}
	defer func() { _ = response.Body.Close() }()
	page, _ := io.ReadAll(response.Body)
	return response.StatusCode, string(page)
}

// closesPort waits until nobody answers at the port any more. Another test beside this one may get it
// next, for a moment, so the state is nobody's.
func (c *carrier) closesPort(to string) {
	c.t.Helper()
	c.eventually("the port is closed", func() bool {
		status, _ := visit(to + "?state=nobodys&code=late")
		return status == 0
	})
}

func (c *carrier) eventually(what string, holds func() bool) {
	c.t.Helper()
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		c.mu.Lock()
		held := holds()
		c.mu.Unlock()
		if held {
			return
		}
	}
	c.t.Fatalf("never: %s (said %v, asked %v)\n%s", what, c.said, c.asked, c.log.String())
}

func (i *integrations) idle() bool {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.current == nil
}

func (c *carrier) settles() {
	c.t.Helper()
	c.eventually("the sign-in is over", c.idle)
}

func (c *carrier) tap() {
	c.t.Helper()
	asked := c.given.integrationAsked
	c.mu.Lock()
	c.at = append(c.at, asked.Address[:strings.Index(asked.Address, "/api/")])
	c.mu.Unlock()
	c.taps++
	asked.Address = asked.Address[:len(asked.Address)-32] + strings.Repeat(fmt.Sprint(c.taps), 32)
	c.mu.Lock()
	before := len(c.opened) + c.goesOn
	c.mu.Unlock()
	c.integrations.asked(asked)
	c.eventually("the app acts on the tap", func() bool { return len(c.opened)+c.goesOn > before || c.idle() })
}

func (c *carrier) step(step string) {
	c.t.Helper()
	if network, found := strings.CutPrefix(step, "tap in "); found {
		c.settledOrHeld()
		environment := "https://launchpad.bob." + network + ".lazurio.io"
		c.given.Page, c.given.Address = environment+"/integrations", environment+handOverPath+"?session="+strings.Repeat("0", 32)
		step = "tap"
	}
	if change, found := strings.CutPrefix(step, "the account "); found && change != "changes" {
		c.listChanges(change)
		return
	}
	answer := func(fields string) int {
		c.mu.Lock()
		to := c.returnTo
		c.mu.Unlock()
		status, page := visit(to + "?" + fields)
		if strings.Contains(page, "secret-") || (status == http.StatusOK) != strings.Contains(page, "Go back to Lazurio App") {
			c.t.Errorf("the browser shows %d %q", status, page)
		}
		return status
	}
	switch step {
	case "tap":
		c.tap()
	case "the service answers":
		answer("state=" + secretState + "&code=" + secretCode)
	case "the service refuses":
		answer("state=" + secretState + "&error=access_denied")
	case "another state arrives":
		if status := answer("state=another&code=" + secretCode); status != http.StatusNotFound {
			c.t.Errorf("another state is answered %d", status)
		}
	case "the window closes":
		c.integrations.asked(integrationAsked{Closed: true})
	case "the page is left":
		c.integrations.asked(integrationAsked{Left: true})
		c.settles()
	case "the page is lost":
		c.integrations.asked(integrationAsked{Lost: true})
	case "the account changes":
		c.person.forget(accountNamed("first"))
	case "another account signs in":
		c.person.mu.Lock()
		err := c.person.begin(session{RefreshToken: tokenOf("second"), Account: accountNamed("second")})
		c.person.mu.Unlock()
		if err != nil {
			c.t.Fatal(err)
		}
		c.eventually("the networks of the other account", func() bool { return c.runs("second") })
	case "9m pass", "11m pass":
		minutes := map[string]time.Duration{"9m pass": 9, "11m pass": 11}[step]
		c.mu.Lock()
		c.late += minutes * time.Minute
		c.mu.Unlock()
	case "the app is back in front":
		c.returned()
	case "the port is taken away", "another app takes the port":
		var back *integrationReturn
		c.eventually("a sign-in waits at its port", func() bool {
			c.integrations.mu.Lock()
			defer c.integrations.mu.Unlock()
			if c.current != nil {
				back = c.current.back
			}
			return back != nil
		})
		for _, server := range back.servers {
			_ = server.Close()
		}
		if step == "another app takes the port" {
			other, err := listenOn("127.0.0.1", back.port)
			if err != nil {
				c.t.Fatal(err)
			}
			stranger := &http.Server{Handler: http.NotFoundHandler(), ReadHeaderTimeout: time.Second}
			go func() { _ = stranger.Serve(other) }()
			c.t.Cleanup(func() { _ = stranger.Close() })
		}
	case "the network goes":
		c.mu.Lock()
		c.offline = true
		c.mu.Unlock()
	case "the network is back":
		c.eventually("the app tries in vain", func() bool { return c.lost > 1 })
		c.mu.Lock()
		c.offline = false
		c.mu.Unlock()
	case "the network is there":
		c.mu.Lock()
		c.offline = false
		c.mu.Unlock()
		time.Sleep(5 * c.again) // Time enough for who would still ask.
	case "the app ends":
		c.ends()
	case "the system ends the app":
		// Nothing it still says or asks comes through, as from a process that is gone.
		c.settledOrHeld()
		c.mu.Lock()
		c.offline = true
		c.mu.Unlock()
		c.person.sayMu.Lock()
		c.person.out = io.Discard
		c.person.sayMu.Unlock()
		c.ends()
	case "the app starts", "the app starts without a network":
		c.mu.Lock()
		c.offline = step != "the app starts"
		c.mu.Unlock()
		c.start()
		c.recover()
	default:
		c.t.Fatalf("no such step: %s", step)
	}
}

// settledOrHeld lets a delivery under way end; a sign-in that waits for the person stays.
func (c *carrier) settledOrHeld() {
	c.integrations.mu.Lock()
	current := c.current
	c.integrations.mu.Unlock()
	if current != nil && current.back.answered() {
		c.settles()
	}
}

// listChanges has Lazurio Auth answer with another list, "loses <network>" or "moves the zone of <one> to
// <other>", and the app read it.
func (c *carrier) listChanges(change string) {
	c.t.Helper()
	words := strings.Fields(change)
	c.mu.Lock()
	networks := maps.Clone(c.lists["first"])
	if words[0] == "loses" {
		delete(networks, words[1])
	} else {
		from, to := words[4], words[6]
		networks[to] = append(slices.Clone(networks[to]), networks[from]...)
		networks[from] = []string{"other." + from + ".lazurio.ai"}
	}
	c.lists = map[string]map[string][]string{"first": networks}
	reads := c.reads
	c.mu.Unlock()
	c.person.networks.readSoon()
	c.eventually("the list is taken", func() bool {
		return c.reads > reads && maps.EqualFunc(c.running, networks, func(led, zones []string) bool {
			return slices.Equal(slices.Sorted(slices.Values(led)), slices.Sorted(slices.Values(zones)))
		})
	})
}

// The sign-in goes through the network of the page's Environment and ends with it.
func TestIntegrationNetworks(t *testing.T) {
	cases := readIntegrationCases(t)
	if len(cases.Networks) == 0 {
		t.Fatal("no cases")
	}
	for _, one := range cases.Networks {
		t.Run(one.Name, func(t *testing.T) {
			t.Parallel()
			c := newCarrier(t, cases.HandOver, "", one.Lists)
			c.several = true
			for _, step := range one.Steps {
				c.step(step)
			}
			if !one.Waits {
				c.settles()
			}
			c.eventually("the window, the person and the Environment hear of it", func() bool {
				return c.closed >= one.Closed && c.interrupted == one.Interrupted && len(c.asked) >= len(one.Environment)
			})
			time.Sleep(3 * c.again) // Nothing more comes.
			c.mu.Lock()
			if waits := !c.idle(); waits != one.Waits {
				t.Errorf("the sign-in waits: %t", waits)
			}
			if one.Opened > 1 && one.Waits {
				slices.Sort(c.asked) // Two sign-ins at once have no order between them.
			}
			if !slices.Equal(c.asked, one.Environment) {
				t.Errorf("the Environments were asked for %q, want %q", c.asked, one.Environment)
			}
			if len(c.opened) != one.Opened || c.closed != one.Closed || c.goesOn != 0 {
				t.Errorf("opened %d, closed %d, went on %d; want %+v", len(c.opened), c.closed, c.goesOn, one)
			}
			to := c.returnTo
			c.mu.Unlock()
			if !one.Waits {
				if status, _ := visit(to + "?state=" + secretState + "&code=late"); status != 0 {
					t.Errorf("after the end the port answers %d", status)
				}
			}
		})
	}
}

// The window had the control server's page of a device before. A device that comes to run closes that page,
// never the service's.
func TestIntegrationKeepsItsWindow(t *testing.T) {
	c := newCarrier(t, readIntegrationCases(t).HandOver, "", oneOrganization)
	registration := c.person.networks.registrationOf("example-env")
	registration.change(func() { registration.outside = true })
	c.tap()
	state, _ := joinedNode("example-env").look(t.Context())
	registration.reported(state)
	c.step("the service answers")
	c.settles()
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.windowDone > 0 || c.closed != 1 {
		t.Errorf("the window is closed %d times by a device and %d times by the sign-in", c.windowDone, c.closed)
	}
}

func TestIntegrationSignIns(t *testing.T) {
	cases := readIntegrationCases(t)
	for _, one := range cases.SignIns {
		t.Run(one.Name, func(t *testing.T) {
			t.Parallel()
			c := newCarrier(t, cases.HandOver, one.EnvironmentIs, oneOrganization)
			for _, step := range one.Steps {
				c.step(step)
			}
			if !one.Waits {
				c.settles()
			}
			c.eventually("the window, the person and the Environment hear of it", func() bool {
				return c.closed >= one.Closed && c.interrupted == one.Interrupted && len(c.asked) >= len(one.Environment)
			})
			if waits := !c.idle(); waits != one.Waits {
				t.Errorf("the sign-in waits: %t", waits)
			}
			c.mu.Lock()
			if one.Environment[0] == "cancel" {
				slices.Sort(c.asked) // Two sign-ins at once have no order between them.
			}
			if !slices.Equal(c.asked, one.Environment) {
				t.Errorf("the Environment was asked for %q, want %q", c.asked, one.Environment)
			}
			if len(c.opened) != one.Opened || c.closed != one.Closed || c.goesOn != 0 {
				t.Errorf("opened %d, closed %d, went on %d; want %+v", len(c.opened), c.closed, c.goesOn, one)
			}
			// What the Environment set reaches the web view.
			if one.Opened > 0 && !slices.Contains(c.set, "gateway=renewed; Path=/; Secure; HttpOnly") {
				t.Errorf("the web view keeps %q", c.set)
			}
			to := c.returnTo
			c.mu.Unlock()
			c.close()
			// The port is closed, so a late answer reaches nothing.
			if to != "" && one.Name != "another app has the port" {
				c.closesPort(to)
			}
		})
	}
}

func TestIntegrationHandOvers(t *testing.T) {
	cases := readIntegrationCases(t)
	for _, raw := range cases.HandOvers {
		one := cases.HandOver
		one.InputMillis = new(*cases.HandOver.InputMillis) // Or each case would change the next one's.
		if err := json.Unmarshal(raw, &one); err != nil {
			t.Fatal(err)
		}
		t.Run(one.Name, func(t *testing.T) {
			c := newCarrier(t, one, "", oneOrganization)
			if !one.Account {
				c.person.forget(accountNamed("first"))
			}
			c.at = []string{handOverForm.ReplaceAllString(c.given.Address, "$1")}
			c.integrations.asked(c.given.integrationAsked)
			c.eventually("an answer to the page", func() bool { return len(c.opened)+c.goesOn > 0 })
			c.mu.Lock()
			defer c.mu.Unlock()
			if taken := len(c.opened) == 1; taken != one.Taken || c.goesOn == 1 == one.Taken || len(c.asked) > 0 != one.Taken {
				t.Errorf("taken over: %t, the page went on %d times, the Environment was asked for %q", taken, c.goesOn, c.asked)
			}
		})
	}
}

func TestIntegrationServices(t *testing.T) {
	const back = "http://localhost:4711/api/oauth/callback"
	fill := strings.NewReplacer("{return}", url.QueryEscape(back), "{state}", "a%2Bstate")
	for _, one := range readIntegrationCases(t).Services {
		if opens := opensAt(fill.Replace(one.URL), back, "a+state"); opens != one.Opens {
			t.Errorf("%s: opens %t", one.Name, opens)
		}
	}
	for name, state := range map[string]string{"empty": "", "spaces": "  ", "a control sign": "a\nb", "too long": strings.Repeat("a", longestParameter+1)} {
		if opensAt("https://service.example/?"+url.Values{"redirect_uri": {back}, "state": {state}}.Encode(), back, state) {
			t.Errorf("a state that is %s opens", name)
		}
	}

	// What belongs to Lazurio is the same as for the pages of all three apps.
	data, err := os.ReadFile("../../packages/shared/navigation/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var navigation struct {
		Destinations []struct{ Address, Opens string }
	}
	if err := json.Unmarshal(data, &navigation); err != nil || len(navigation.Destinations) < 50 {
		t.Fatalf("%d destinations (%v)", len(navigation.Destinations), err)
	}
	opened := 0
	for _, one := range navigation.Destinations {
		address, _, _ := strings.Cut(one.Address, "#")
		address, _, _ = strings.Cut(address, "?")
		opens := opensAt(address+"?redirect_uri="+url.QueryEscape(back)+"&state=s", back, "s")
		if opens && one.Opens != "SystemBrowser" {
			t.Errorf("%s opens in the system's window, but it is %s", one.Address, one.Opens)
		}
		if opens {
			opened++
		}
	}
	if opened < 5 {
		t.Errorf("only %d of them open", opened)
	}
}

func TestIntegrationReturns(t *testing.T) {
	back, err := listenForIntegration(time.Now, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	defer back.close()
	for _, one := range readIntegrationCases(t).Returns {
		t.Run(one.Name, func(t *testing.T) {
			for _, family := range loopbacks {
				back.mu.Lock()
				back.took, back.state = false, secretState
				back.mu.Unlock()
				status, head := raw(t, family, back.port, one.Method, one.Host, strings.ReplaceAll(one.Target, "{state}", secretState))
				if (status == http.StatusOK) != (one.Answer != nil) || status != http.StatusOK && status != http.StatusNotFound {
					t.Fatalf("%s: answered %d", family, status)
				}
				if head.Get("Cache-Control") != "no-store" || head.Get("Referrer-Policy") != "no-referrer" {
					t.Errorf("the answer has %v", head)
				}
				if one.Answer == nil {
					if back.answered() {
						t.Error("it is taken all the same")
					}
					continue
				}
				if want := "default-src 'none'"; !strings.Contains(head.Get("Content-Security-Policy"), want) {
					t.Errorf("the page has %v", head)
				}
				want := map[string]string{}
				for name, value := range one.Answer {
					want[name] = strings.ReplaceAll(value, "{state}", secretState)
				}
				if got := <-back.answer; !reflect.DeepEqual(got, want) {
					t.Errorf("%s: %v, want %v", family, got, want)
				}
			}
		})
	}
	for name, target := range map[string]string{
		"a long value":         "&code=" + strings.Repeat("a", longestParameter+1),
		"a long name":          "&code=a&" + strings.Repeat("a", longestName+1) + "=1",
		"a long foreign value": "&code=a&x=" + strings.Repeat("a", longestParameter+1),
		"a long request":       "&code=a&x=" + strings.Repeat("a", longestParameter) + "&y=" + strings.Repeat("a", longestParameter),
	} {
		back.expect(secretState)
		if status, _ := raw(t, "::1", back.port, "", "", integrationReturnPath+"?state="+secretState+target); status != http.StatusNotFound {
			t.Errorf("%s is answered %d", name, status)
		}
	}
}

// raw sends the request's line as it is, without anybody who would tidy it up.
func raw(t *testing.T, family string, port int, method, host, target string) (int, http.Header) {
	t.Helper()
	if method == "" {
		method = http.MethodGet
	}
	if host == "" {
		host = "localhost"
	}
	conn, err := net.Dial("tcp", net.JoinHostPort(family, fmt.Sprint(port)))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	_, _ = fmt.Fprintf(conn, "%s %s HTTP/1.1\r\nHost: %s:%d\r\n\r\n", method, target, host, port)
	response, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	return response.StatusCode, response.Header
}

// Of many answers at once one is taken.
func TestIntegrationAnswerIsTakenOnce(t *testing.T) {
	back, err := listenForIntegration(time.Now, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	defer back.close()
	back.expect(secretState)
	var visits sync.WaitGroup
	taken := make(chan int, 20)
	for range cap(taken) {
		visits.Go(func() {
			status, _ := visit(back.address() + "?state=" + secretState + "&code=" + secretCode)
			taken <- status
		})
	}
	visits.Wait()
	close(taken)
	count := 0
	for status := range taken {
		if status == http.StatusOK {
			count++
		} else if status != http.StatusNotFound {
			t.Errorf("one is answered %d", status)
		}
	}
	if count != 1 || len(back.answer) != 1 {
		t.Errorf("%d answers were taken, %d handed on", count, len(back.answer))
	}
}
