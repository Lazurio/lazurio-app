//go:build lazurio_mobile

package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"tailscale.com/ipn"
)

// Signs a person in to an Integration in the system's window and brings the service's answer back to
// the Environment, for both phones in one place. It is the phone's counterpart of the desktop's
// IntegrationSignIn.ts and keeps the same contract (LazurioPlatform, docs/integrations.md, "A sign-in
// Lazurio App carries"). The system's browser reaches no Environment, so the service returns to a port
// of this library (mobile_integration_return.go).
//
// The page only navigates to the hand-over's address, which the app stops. It never gets the service's
// address, the port, the state or the code, and none of them reaches the log or the disk.

const (
	handOverPath = "/api/integrations/app-return"
	// afterInput is how long after the person's last touch or key in the page a hand-over still counts
	// as theirs: the Environment first asks the service, and may save a server before that.
	afterInput = time.Minute
	// integrationLasts is the whole life of a sign-in, of the phone's clock, so a sleep counts too.
	integrationLasts = 10 * time.Minute
	// The Environment registers the app at the service before it answers.
	startWithin  = 90 * time.Second
	finishWithin = 90 * time.Second
	cancelWithin = 10 * time.Second
	// endWithin is how long the end of a conversation waits for the last word to the Environment.
	endWithin = 2 * time.Second
	// integrationKey keeps the handle of the sign-in under way, sealed: the next start of the app tells
	// of one that the system ended together with the app.
	integrationKey = ipn.StateKey("integration")
)

var (
	// The web views give an address in one canonical form. Anything else did not come from a page's load.
	handOverForm    = regexp.MustCompile(`^(https://[a-z0-9.-]+)` + handOverPath + `\?session=([0-9a-f]{32})$`)
	environmentForm = regexp.MustCompile(`^https://launchpad(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+\.lazurio\.io$`)
	// The Launchpad's Integrations, or Chat's step page of one connection.
	integrationsForm = regexp.MustCompile(`^/(integrations(/[^?#]*)?|step/connections)([?#].*)?$`)
	// A service's address: HTTPS, no credentials, nothing two readers could take differently.
	serviceForm = regexp.MustCompile(`^https://([A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])(:[0-9]{1,5})?([/?#][!-\[\]-~]*)?$`)
)

// integrationAsked is what the app says of a page's hand-over and of what becomes of its page.
type integrationAsked struct {
	// The address the page navigates to, the page's own, and whether the page's main frame asks.
	Address string `json:"address"`
	Page    string `json:"page"`
	Top     bool   `json:"top"`
	// How long ago the person last touched the page or pressed a key in it; nil when never.
	InputMillis *int64 `json:"inputMillis"`
	// The page is part of a sign-in to Lazurio.
	SigningIn bool `json:"signingIn"`
	// The web view's cookies for the Environment. They stay in memory.
	Cookies string `json:"cookies"`

	// The page is gone, or has another address.
	Left bool `json:"left"`
	// The system ended the page.
	Lost bool `json:"lost"`
	// The person closed the system's window, or it did not open.
	Closed bool `json:"closed"`
	// The Environment the cookies are for, in answer to Interrupted.
	Interrupted string `json:"interrupted"`
}

// integrationSaid is what the app hears.
type integrationSaid struct {
	// The app does not take the hand-over: the page goes on to its address, as in any browser.
	GoesOn bool `json:"goesOn,omitempty"`
	// The service's address, for the system's window.
	Open string `json:"open,omitempty"`
	// The window has nothing more to do.
	Close bool `json:"close,omitempty"`
	// What the Environment set in the web view's cookies, and its address.
	Cookies     []string `json:"cookies,omitempty"`
	Environment string   `json:"environment,omitempty"`
	// The sign-in ended with the app or its page, which cannot tell the person. After a new start it
	// names the Environment, whose cookies the library needs to cancel it there.
	Interrupted bool `json:"interrupted,omitempty"`
}

// handOver is the sign-in a page hands over: its handle at one Environment.
type handOver struct {
	Environment string `json:"environment"`
	Session     string `json:"session"`
}

func (h handOver) host() string { return strings.TrimPrefix(h.Environment, "https://") }

// handOverOf gives the hand-over the app takes, or nil: of the page's main frame, for its own
// Environment, after the person's touch or key, outside a sign-in to Lazurio.
func handOverOf(asked integrationAsked) *handOver {
	parts := handOverForm.FindStringSubmatch(asked.Address)
	if parts == nil || !environmentForm.MatchString(parts[1]) {
		return nil
	}
	path, same := strings.CutPrefix(asked.Page, parts[1])
	if !same || !integrationsForm.MatchString(path) || !asked.Top || asked.SigningIn {
		return nil
	}
	if input := asked.InputMillis; input == nil || *input < 0 || *input > afterInput.Milliseconds() {
		return nil
	}
	return &handOver{Environment: parts[1], Session: parts[2]}
}

// opensAt tells whether the system's window may open the address: a service outside Lazurio that
// returns to exactly this attempt's address and state.
func opensAt(address, returnAddress, state string) bool {
	parts := serviceForm.FindStringSubmatch(address)
	if parts == nil || isLazurioHost(strings.ToLower(strings.TrimSuffix(parts[1], "."))) {
		return false
	}
	plain, _, _ := strings.Cut(address, "#")
	_, query, _ := strings.Cut(plain, "?")
	fields, ok := queryOf(query)
	return ok && isParameter(state) &&
		len(fields["redirect_uri"]) == 1 && fields["redirect_uri"][0] == returnAddress &&
		len(fields["state"]) == 1 && fields["state"][0] == state
}

// isLazurioHost is the rule of Navigation.ts; packages/shared/navigation/cases.json holds them together.
func isLazurioHost(name string) bool {
	for _, domain := range []string{"lazurio.io", "lazurio.app"} {
		if name == domain || strings.HasSuffix(name, "."+domain) {
			return true
		}
	}
	return name == "auth.lazurio.ai" || name == "dashboard.lazurio.ai"
}

// Why a sign-in ended before its answer.
var (
	errPageLeft       = errors.New("the page is gone")
	errPageLost       = errors.New("the system ended the page")
	errWindowClosed   = errors.New("the window is closed")
	errAccountChanged = errors.New("another account or none")
	errReplaced       = errors.New("another sign-in began")
	errAppEnds        = errors.New("the app ends")
	errExpired        = errors.New("it took too long")
	errPortLost       = errors.New("the port is taken")
	errNetworkLeft    = errors.New("its network left the app")
	errRefused        = errors.New("the Environment refused")
	errAddress        = errors.New("the service's address is not one to open")
)

// integrations carries one sign-in at a time, as the phone has one window.
type integrations struct {
	person *signIn
	logger *slog.Logger
	http   *http.Client
	// networkOf gives the network of this app that leads to the host.
	networkOf func(host string) (listedNetwork, bool)
	now       func() time.Time
	// again is the pause before the answer is sent once more, when the Environment was out of reach.
	again time.Duration

	// life ends with the conversation.
	life context.Context
	quit context.CancelCauseFunc

	mu      sync.Mutex
	current *integrationAttempt
	// remembered is the sign-in the disk tells the next start of.
	remembered handOver
	// interrupted is the sign-in an earlier run of the app did not finish, until the app gives its page's
	// cookies. late is the word about it on its way to the Environment.
	interrupted *handOver
	late        *integrationAttempt
	running     sync.WaitGroup
}

// integrationAttempt is one sign-in from the hand-over to the Environment's word about it.
type integrationAttempt struct {
	handOver
	// network is the one of the Environment, which the sign-in goes through from its beginning to its end.
	network listedNetwork
	// done is closed once nothing of it is under way.
	done    chan struct{}
	cookies string
	ends    time.Time
	end     context.CancelCauseFunc
	back    *integrationReturn
}

func newIntegrations(person *signIn, way Router, logger *slog.Logger) *integrations {
	i := &integrations{
		person: person, logger: logger, again: time.Second,
		// Without the monotonic part, which stands still while a phone sleeps.
		now:       func() time.Time { return time.Now().Round(0) },
		networkOf: person.networks.networkOf,
	}
	i.life, i.quit = context.WithCancelCause(context.Background())
	person.changed = i.accountChanged
	person.networks.changes = i.networksChange
	i.http = &http.Client{
		// The app's own way to an Environment or none, and no connection kept over the app's sleep.
		Transport: &http.Transport{
			DisableKeepAlives: true, ForceAttemptHTTP2: true,
			DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
				host, _, err := net.SplitHostPort(address)
				if err != nil {
					return nil, err
				}
				dial, ok := way.DialerFor(host)
				if !ok {
					return nil, errNoPeer
				}
				ctx, cancel := context.WithTimeout(ctx, dialTimeout)
				defer cancel()
				return dial(ctx, network, address)
			},
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return i
}

func (i *integrations) say(said integrationSaid) { i.person.say(libraryEvent{Integration: &said}) }

// asked takes one event of the app.
func (i *integrations) asked(asked integrationAsked) {
	switch {
	case asked.Address != "":
		i.take(asked)
	case asked.Lost:
		i.stop(errPageLost)
	case asked.Left:
		i.stop(errPageLeft)
	case asked.Closed:
		i.stop(errWindowClosed)
	case asked.Interrupted != "":
		i.cancelInterrupted(asked.Interrupted, asked.Cookies)
	}
}

// stop ends the sign-in under way. The window that closes after the service's answer came ends nothing.
func (i *integrations) stop(why error) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.current == nil || errors.Is(why, errWindowClosed) && i.current.back != nil && i.current.back.answered() {
		return
	}
	i.current.end(why)
}

// accountChanged ends everything a page of the session before began.
func (i *integrations) accountChanged() {
	i.stop(errAccountChanged)
	i.mu.Lock()
	defer i.mu.Unlock()
	i.interrupted = nil
	if i.late != nil {
		i.late.end(errAccountChanged)
	}
}

// networksChange ends the sign-in whose Environment is no longer in the same network, and waits a moment
// while its last word still finds the way there. The networks call it before they change, and once more
// after it for a sign-in that began meanwhile.
func (i *integrations) networksChange(wanted []listedNetwork) {
	i.mu.Lock()
	leaving := i.current
	if leaving != nil {
		if next, ok := networkFor(wanted, leaving.host()); ok && next.sameAs(leaving.network) {
			leaving = nil
		} else {
			leaving.end(errNetworkLeft)
		}
	}
	if i.late != nil {
		if _, ok := networkFor(wanted, i.late.host()); !ok {
			i.late.end(errNetworkLeft)
		}
	}
	i.mu.Unlock()
	if leaving != nil {
		select {
		case <-leaving.done:
		case <-time.After(endWithin):
		}
	}
}

// take begins at once, so that whatever ends the page from now on ends the sign-in too.
func (i *integrations) take(asked integrationAsked) {
	given := handOverOf(asked)
	if given == nil {
		i.say(integrationSaid{GoesOn: true})
		return
	}
	network, ours := i.networkOf(given.host())
	if !ours {
		i.say(integrationSaid{GoesOn: true})
		return
	}
	i.stop(errReplaced)
	ctx, end := context.WithCancelCause(i.life)
	attempt := &integrationAttempt{
		handOver: *given, network: network, cookies: asked.Cookies, ends: i.now().Add(integrationLasts), end: end,
		done: make(chan struct{}),
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	if ctx.Err() != nil {
		end(nil)
		return
	}
	i.current = attempt
	i.running.Go(func() {
		defer close(attempt.done)
		defer end(nil)
		defer func() {
			i.mu.Lock()
			defer i.mu.Unlock()
			if i.current == attempt {
				i.current = nil
			}
		}()
		subject := i.person.subject(ctx)
		if subject == "" {
			// The page is still there when only the session or the network went meanwhile.
			if why := context.Cause(ctx); why == nil || errors.Is(why, errAccountChanged) || errors.Is(why, errNetworkLeft) {
				i.say(integrationSaid{GoesOn: true})
			}
			return
		}
		i.carry(ctx, attempt, subject)
	})
}

// carry brings the sign-in to its end. One that stops ends at the Environment too, so the page stops
// waiting; an answer already delivered there keeps its own outcome.
func (i *integrations) carry(ctx context.Context, attempt *integrationAttempt, subject string) {
	ctx, cancel := context.WithTimeoutCause(ctx, integrationLasts, errExpired)
	defer cancel()
	opened, err := i.attempt(ctx, attempt, subject)
	if cause := context.Cause(ctx); err != nil && cause != nil {
		err = cause
	}
	if opened && !errors.Is(err, errWindowClosed) && !errors.Is(err, errReplaced) {
		i.say(integrationSaid{Close: true})
	}
	if err == nil {
		i.logger.Info("integration: returned")
		return
	}
	// Each of these errors is a fixed text, without any address, state or code.
	i.logger.Warn("integration: stopped", "why", err)
	if errors.Is(err, errPageLost) || errors.Is(err, errPortLost) {
		i.say(integrationSaid{Interrupted: true})
	}
	within := cancelWithin
	if errors.Is(err, errAppEnds) || errors.Is(err, errNetworkLeft) || errors.Is(err, errAccountChanged) {
		within = endWithin // Nobody holds the way open for longer.
	}
	i.cancel(context.WithoutCancel(ctx), attempt.handOver, attempt.cookies, within)
	// Not when the app ends before the Environment heard of it: the next start tells it once more.
	if !errors.Is(err, errAppEnds) {
		i.forget(attempt.handOver)
	}
}

func (i *integrations) attempt(ctx context.Context, attempt *integrationAttempt, subject string) (opened bool, err error) {
	back, err := listenForIntegration(i.now, attempt.ends)
	if err != nil {
		return false, err
	}
	defer back.close()
	i.mu.Lock()
	attempt.back = back
	i.mu.Unlock()

	var started struct {
		URL   string `json:"url"`
		State string `json:"state"`
	}
	asks, cancel := context.WithTimeout(ctx, startWithin)
	err = i.post(asks, attempt.handOver, attempt.cookies, handOverPath+"/start",
		map[string]any{"session": attempt.Session, "port": back.port, "subject": subject}, &started, nil)
	cancel()
	if err != nil {
		return false, err
	}
	if !opensAt(started.URL, back.address(), started.State) {
		return false, errAddress
	}
	back.expect(started.State)
	i.remember(attempt.handOver)
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	i.person.networks.windowElsewhere()
	i.say(integrationSaid{Open: started.URL})

	var answer map[string]string
	select {
	case answer = <-back.answer:
	case <-back.lost:
		return true, errPortLost
	case <-ctx.Done():
		return true, ctx.Err()
	}
	// The app comes back to the front for it: Android may have taken the network from it meanwhile.
	i.say(integrationSaid{Close: true})
	back.close()
	return false, i.deliver(ctx, attempt, answer)
}

// deliver hands the answer over once. It tries again only while no byte of it left the phone.
func (i *integrations) deliver(ctx context.Context, attempt *integrationAttempt, answer map[string]string) error {
	for {
		var sent atomic.Bool
		var finished struct {
			Kind string `json:"kind"`
		}
		asks, cancel := context.WithTimeout(ctx, finishWithin)
		err := i.post(asks, attempt.handOver, attempt.cookies, handOverPath+"/finish",
			map[string]any{"session": attempt.Session, "answer": answer}, &finished, func() {
				sent.Store(true)
				// From here on the Environment knows how it ended, whatever becomes of the app.
				i.forget(attempt.handOver)
			})
		cancel()
		switch finished.Kind {
		case "connected", "pending", "ended":
			if err == nil {
				return nil
			}
		}
		if sent.Load() || ctx.Err() != nil {
			return errRefused
		}
		select {
		case <-time.After(i.again):
		case <-ctx.Done():
		}
	}
}

// cancel tells the Environment that the sign-in ended, and whether the Environment heard it.
func (i *integrations) cancel(ctx context.Context, given handOver, cookies string, within time.Duration) bool {
	ctx, cancel := context.WithTimeout(ctx, within)
	defer cancel()
	var heard atomic.Bool
	err := i.post(ctx, given, cookies, "/api/integrations/cancel", map[string]any{"session": given.Session}, nil, func() { heard.Store(true) })
	if err != nil {
		i.logger.Warn("integration: not cancelled at the Environment", "heard", heard.Load())
	}
	return heard.Load()
}

// post asks the Environment as its own page does, with the page's session and over the app's own
// network. An error never says more than that it failed: the one of a request holds its address.
func (i *integrations) post(ctx context.Context, to handOver, cookies, path string, body, answer any, sent func()) error {
	sends, err := json.Marshal(body)
	if err != nil {
		return errRefused
	}
	if sent != nil {
		ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{GotConn: func(httptrace.GotConnInfo) { sent() }})
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, to.Environment+path, bytes.NewReader(sends))
	if err != nil {
		return errRefused
	}
	// The body is never sent a second time by itself.
	request.GetBody = nil
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Origin", to.Environment)
	request.Header.Set("Sec-Fetch-Site", "same-origin")
	request.Header.Set("User-Agent", "LazurioApp")
	if cookies != "" {
		request.Header.Set("Cookie", cookies)
	}
	response, err := i.http.Do(request)
	if err != nil {
		return errRefused
	}
	defer func() { _ = response.Body.Close() }()
	// The gateway may renew the session with any answer, as it does for the page's own requests.
	if set := response.Header.Values("Set-Cookie"); len(set) > 0 {
		i.say(integrationSaid{Cookies: set, Environment: to.Environment})
	}
	if response.StatusCode != http.StatusOK {
		return errRefused
	}
	if answer == nil {
		return nil
	}
	if json.NewDecoder(io.LimitReader(response.Body, 1<<16)).Decode(answer) != nil {
		return errRefused
	}
	return nil
}

// returned looks after the port when the app is in front again: a system may take it from an app that
// sleeps, and a clock that stood still did not end the sign-in.
func (i *integrations) returned() {
	var back *integrationReturn
	i.mu.Lock()
	if attempt := i.current; attempt != nil {
		back = attempt.back
		if !i.now().Before(attempt.ends) {
			attempt.end(errExpired)
		}
	}
	i.mu.Unlock()
	if back != nil {
		back.keepListening()
	}
}

// remember keeps the handle of the sign-in the window is open for. It is no secret of the service: only
// with the page's session does it say anything to the Environment.
func (i *integrations) remember(given handOver) {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.remembered = given
	kept, _ := json.Marshal(given)
	i.write(kept)
}

// forget removes the handle, unless another sign-in has its own there by now.
func (i *integrations) forget(given handOver) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.remembered == given {
		i.remembered = handOver{}
		i.write(nil)
	}
}

func (i *integrations) write(kept []byte) {
	if i.person.store == nil {
		return
	}
	if err := i.person.store.WriteState(integrationKey, kept); err != nil {
		i.logger.Error("integration: the handle is not written", "error", err)
	}
}

// recover tells of a sign-in that ended with an earlier run of the app, once.
func (i *integrations) recover() {
	if i.person.store == nil {
		return
	}
	data, err := i.person.store.ReadState(integrationKey)
	if err != nil || len(data) == 0 {
		return
	}
	i.write(nil)
	var given handOver
	if json.Unmarshal(data, &given) != nil || !environmentForm.MatchString(given.Environment) {
		return
	}
	i.mu.Lock()
	i.interrupted = &given
	i.mu.Unlock()
	i.say(integrationSaid{Interrupted: true, Environment: given.Environment})
}

func (i *integrations) cancelInterrupted(environment, cookies string) {
	i.mu.Lock()
	defer i.mu.Unlock()
	given := i.interrupted
	i.interrupted = nil
	if given == nil || given.Environment != environment || i.life.Err() != nil {
		return
	}
	ctx, end := context.WithCancelCause(i.life)
	late := &integrationAttempt{handOver: *given, end: end}
	i.late = late
	i.running.Go(func() {
		defer end(nil)
		defer func() {
			i.mu.Lock()
			defer i.mu.Unlock()
			if i.late == late {
				i.late = nil
			}
		}()
		// The node may need a while after its start.
		for until := i.now().Add(startWithin); i.now().Before(until) && ctx.Err() == nil; {
			if i.cancel(ctx, *given, cookies, startWithin) {
				return
			}
			select {
			case <-time.After(i.again):
			case <-ctx.Done():
			}
		}
	})
}

// close ends the sign-in with the app and waits for its last word to the Environment.
func (i *integrations) close() {
	i.mu.Lock()
	i.quit(errAppEnds)
	i.mu.Unlock()
	i.running.Wait()
}

// subject names the signed-in account as Lazurio does everywhere, `<issuer>/<sub>`, or is "" when nobody
// is signed in. The refresh token of Lazurio Auth, a JWT, says whose session it is.
func (s *signIn) subject(ctx context.Context) string {
	select {
	case <-s.opened:
	case <-ctx.Done():
		return ""
	}
	s.mu.Lock()
	token := s.read().RefreshToken
	s.mu.Unlock()
	var claims struct {
		Subject string `json:"sub"`
	}
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return ""
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || json.Unmarshal(payload, &claims) != nil || claims.Subject == "" {
		return ""
	}
	return s.issuer + "/" + claims.Subject
}

// queryOf reads a query as a browser does, but refuses what a browser would silently repair.
func queryOf(query string) (map[string][]string, bool) {
	fields := map[string][]string{}
	for part := range strings.SplitSeq(query, "&") {
		if part == "" {
			continue
		}
		name, value, _ := strings.Cut(part, "=")
		name, nameErr := url.QueryUnescape(name)
		value, valueErr := url.QueryUnescape(value)
		if nameErr != nil || valueErr != nil {
			return nil, false
		}
		fields[name] = append(fields[name], value)
	}
	return fields, true
}
