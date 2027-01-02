//go:build lazurio_mobile

package main

import (
	"context"
	"crypto/sha256"
	"encoding/base32"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"

	tailnetv1 "github.com/Lazurio/lazurio-app/helpers/tailnet/gen/lazurio/app/tailnet/v1"
)

// The phone registers its own node in the person's network (docs/adr/0011, and docs/adr/0010, point 5,
// for what a phone does otherwise), for both phones in one place. It may do so without a tap only in
// the run whose start found no state of the node, or within 10 minutes of the person's tap. The
// permission lives in memory only and ends for good as the confirmation goes out, the node runs, its
// address leaves the app or another account signs in.
//
// No address, code, cookie or token reaches the log or the disk.

const (
	// tapAllows is how long a tap allows, of the phone's clock, so a sleep counts too.
	tapAllows = 10 * time.Minute

	// A node that starts, or whose registration expired, gets an address by itself; only then is it asked.
	ownAddressWithin   = 10 * time.Second
	askedAddressWithin = 30 * time.Second
	// A confirmed node starts to run within seconds; an unanswered confirmation waits less.
	runsWithin                = 60 * time.Second
	runsAfterUnansweredWithin = 15 * time.Second
	// supersededAtOnce is how many times in a row an address that changed during the walk is followed at
	// once.
	supersededAtOnce = 3

	directoryScope  = "lazurio-network-directory"
	directorySchema = "lazurio.network-directory.v1"
	// appRegistrationField is Lazurio Auth's switch beside `networks` (Auth, docs/network-directory-read.md).
	appRegistrationField = "appRegistration"
)

// againAfter are the waits after tries that met no answer; the last one repeats.
var againAfter = []time.Duration{15 * time.Second, 45 * time.Second, 5 * time.Minute}

// missingAllowed takes an answer of Lazurio Auth without the switch as allowed. Only the file
// mobile_registration_trial.go sets it, which no build but the trial's holds.
var missingAllowed = false

// deviceEvent is what the app shows of this device. The app hears it anew after each change.
type deviceEvent struct {
	// While the node waits for its registration: "connecting", "signIn", "tap" (the person's tap
	// connects it), "failed" or "browser" (only the control server's page can finish it).
	Step string `json:"step,omitempty"`
	// Why the last try ended: "unreachable", "refused", "notFinished", "switchedOff" or "notListed".
	Problem string `json:"problem,omitempty"`
	// While the node runs: how whoever approves the device knows it.
	Name    string `json:"name,omitempty"`
	Code    string `json:"code,omitempty"`
	Address string `json:"address,omitempty"`
	// Lazurio's operator approves the devices of this network, not an Organization's Admin.
	Personal bool `json:"personal,omitempty"`
	// The node was confirmed, but not by this app as far as it knows.
	AccountUnknown bool `json:"accountUnknown,omitempty"`
}

const (
	stepConnecting = "connecting"
	stepSignIn     = "signIn"
	stepTap        = "tap"
	stepFailed     = "failed"
	stepBrowser    = "browser"

	problemUnreachable = "unreachable"
	problemRefused     = "refused"
	problemNotFinished = "notFinished"
	problemSwitchedOff = "switchedOff"
	problemNotListed   = "notListed"
)

// registrationNode is the node as the registration sees it; ownNode is the real one.
type registrationNode interface {
	// look reads what the node is at now, or nil when that says nothing new.
	look(ctx context.Context) (*tailnetv1.NodeState, error)
	// requestLogin has the node ask its control server for a new address.
	requestLogin(ctx context.Context) error
}

type ownNode struct {
	nodes   *Nodes
	tailnet string
}

func (o ownNode) look(ctx context.Context) (*tailnetv1.NodeState, error) {
	server := o.nodes.serverOf(o.tailnet)
	if server == nil {
		return nil, errors.New("the node does not run")
	}
	client, err := server.LocalClient()
	if err != nil {
		return nil, err
	}
	return o.nodes.stateOf(ctx, client)
}

func (o ownNode) requestLogin(ctx context.Context) error { return o.nodes.RequestLogin(ctx, o.tailnet) }

// registration looks after the one node a phone has.
type registration struct {
	signIn *signIn
	logger *slog.Logger
	now    func() time.Time

	// nodeStays is held while the node is being registered: a return must not start it anew then
	// (mobile_return.go).
	nodeStays sync.Mutex

	mu sync.Mutex
	// news is closed and replaced at each change.
	news chan struct{}
	said deviceEvent

	node                registrationNode
	tailnet, controlURL string
	// started is set by the reply to the node's start: only then it is known whether the node is new.
	started          bool
	waits, runs      bool
	address, nodeKey string
	// gone is an address the control server no longer takes.
	gone    string
	running *tailnetv1.Running

	// permitted is set while the app may register the node; tappedAt is zero for a new node, whose
	// permission has no limit of time.
	permitted bool
	tappedAt  time.Time
	// spent ends a new node's permission for good.
	spent bool

	underWay bool
	// walked tells that a walk went to the control server for this wait of the node.
	walked, confirmed bool
	accountUnknown    bool
	personal          bool
	needsSignIn       bool
	problem           string
	notBefore         time.Time
	failures          int
	superseded        int

	away bool
	// stop breaks a try off; nothing after the confirmation went out.
	stop context.CancelFunc
}

func newRegistration(person *signIn, logger *slog.Logger) *registration {
	return &registration{
		signIn: person, logger: logger, news: make(chan struct{}),
		// Nothing the app shows, so it hears the first state whatever a conversation before this one said.
		said: deviceEvent{Step: "none"},
		// Without the monotonic part, which stands still while a phone sleeps.
		now: func() time.Time { return time.Now().Round(0) },
	}
}

// change applies a change and tells whoever waits for one, the app included.
func (r *registration) change(apply func()) {
	r.mu.Lock()
	defer r.mu.Unlock()
	apply()
	close(r.news)
	r.news = make(chan struct{})
	if view := r.view(); view != r.said {
		r.said = view
		r.signIn.say(libraryEvent{Device: &view})
	}
}

// view is what the app shows; the caller holds mu.
func (r *registration) view() deviceEvent {
	switch {
	case r.runs:
		address := ""
		for _, candidate := range r.running.GetAddresses() {
			if ip, err := netip.ParseAddr(candidate); err == nil && ip.Is4() {
				address = candidate
			}
		}
		return deviceEvent{
			Name: r.running.GetName(), Code: deviceCodeOf(r.nodeKey), Address: address,
			Personal: r.personal, AccountUnknown: r.accountUnknown,
		}
	case !r.waits || !r.started:
		return deviceEvent{}
	case r.problem == problemSwitchedOff || r.problem == problemNotListed:
		return deviceEvent{Step: stepBrowser, Problem: r.problem}
	case r.problem != "":
		return deviceEvent{Step: stepFailed, Problem: r.problem}
	case r.permitted && r.needsSignIn:
		return deviceEvent{Step: stepSignIn}
	case r.permitted || r.underWay:
		return deviceEvent{Step: stepConnecting}
	default:
		return deviceEvent{Step: stepTap}
	}
}

// begin takes the reply to the node's start: whether it had no state at all before.
func (r *registration) begin(node registrationNode, start *tailnetv1.StartNode, hadNoState bool) {
	r.change(func() {
		r.node, r.tailnet, r.controlURL, r.started = node, start.GetTailnet(), start.GetControlUrl(), true
		if hadNoState && !r.spent {
			r.permit(time.Time{})
		}
	})
}

// permit lets the app register the node; the caller holds mu.
func (r *registration) permit(tappedAt time.Time) {
	r.permitted, r.tappedAt, r.problem, r.needsSignIn = true, tappedAt, "", false
	r.failures, r.superseded, r.notBefore = 0, 0, time.Time{}
}

// live tells whether the app may register the node now; the caller holds mu. A clock set back ends a
// tap's permission too: nobody knows how long ago it was.
func (r *registration) live() bool {
	if !r.permitted || r.tappedAt.IsZero() {
		return r.permitted
	}
	passed := r.now().Sub(r.tappedAt)
	return passed >= 0 && passed < tapAllows
}

// end ends every permission for good; the caller holds mu.
func (r *registration) end() { r.permitted, r.spent = false, true }

// breakOff stops the try under way; the caller holds mu.
func (r *registration) breakOff() {
	if r.stop != nil {
		r.stop()
	}
}

// reported takes what the node says of itself; its newest report counts.
func (r *registration) reported(state *tailnetv1.NodeState) {
	r.change(func() {
		if r.tailnet != "" && state.GetTailnet() != "" && state.GetTailnet() != r.tailnet {
			return
		}
		login, running := state.GetNeedsLogin(), state.GetRunning()
		r.waits, r.runs, r.address, r.running = login != nil, running != nil, "", running
		switch {
		case running != nil:
			r.end()
			r.problem, r.needsSignIn = "", false
			if key := running.GetNodeKey(); key != r.nodeKey {
				// Without the app's own confirmation nobody here can tell whose account confirmed it.
				r.accountUnknown = r.walked && !r.confirmed && !r.underWay
				r.nodeKey = key
			}
		case login != nil:
			if registrationOf(login.GetLoginUrl(), r.controlURL) != "" {
				r.address = login.GetLoginUrl()
			}
			if r.nodeKey != "" {
				// The node ran and lost its registration: only a tap brings it back.
				r.nodeKey, r.accountUnknown, r.confirmed, r.walked = "", false, false, false
			}
		}
	})
}

// connect is the person's tap, which also signs in whoever has to.
func (s *signIn) connect(ctx context.Context) {
	s.registration.tap()
	if _, signedIn := s.current(ctx); !signedIn {
		s.start(ctx)
	}
}

// tap is the person's tap: the device may be connected again, also after a try that failed.
func (r *registration) tap() {
	r.change(func() {
		if !r.started || !r.waits || r.underWay {
			return
		}
		if r.permitted && r.tappedAt.IsZero() {
			r.problem, r.notBefore = "", time.Time{}
			return
		}
		r.permit(r.now())
	})
}

// left and returned follow the app: a registration runs only in front.
func (r *registration) left() {
	r.change(func() {
		r.away = true
		r.breakOff()
	})
}

func (r *registration) returned() { r.change(func() { r.away = false }) }

// anotherAccount ends every permission: it was given with the account before.
func (r *registration) anotherAccount() {
	r.change(func() {
		r.end()
		r.breakOff()
	})
}

// signedIn goes on with what waited for the sign-in.
func (r *registration) signedIn() {
	r.change(func() { r.needsSignIn, r.notBefore = false, time.Time{} })
}

// leaveApp gives the newest address of a node that waits, for the system's window, or "". From here on
// only a tap lets the app register the node by itself, as somebody may use the address elsewhere.
func (r *registration) leaveApp(ctx context.Context) string {
	leaves := false
	r.change(func() {
		// The confirmation is out or about to go: the address is of no more use to a person.
		if !r.started || !r.waits || (r.underWay && !r.permitted) {
			return
		}
		leaves = true
		r.end()
		r.breakOff()
		// The person sees whose account confirms it in the browser, so the app has no doubt to tell.
		r.walked = false
	})
	if !leaves {
		return ""
	}
	r.until(ctx, askedAddressWithin, func() bool { return !r.underWay })
	r.mu.Lock()
	settled := r.settled()
	r.mu.Unlock()
	if !settled {
		r.askForAddress(ctx)
		r.until(ctx, askedAddressWithin, r.settled)
	}
	return r.usable()
}

// settled tells whether there is nothing more to wait for: the node has an address that its control
// server may still take, or it waits no longer. The caller holds mu.
func (r *registration) settled() bool { return (r.address != "" && r.address != r.gone) || !r.waits }

// usable is the node's address, or "" while it is one the control server no longer takes.
func (r *registration) usable() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.address == r.gone {
		return ""
	}
	return r.address
}

// until waits until the condition holds, at most for the time the app is in front meanwhile; the
// condition runs under mu.
func (r *registration) until(ctx context.Context, within time.Duration, holds func() bool) bool {
	end := time.Now().Add(within)
	for {
		r.mu.Lock()
		held, away, news := holds(), r.away, r.news
		r.mu.Unlock()
		if held {
			return true
		}
		var late <-chan time.Time
		if away {
			end = time.Now().Add(within)
		} else {
			timer := time.NewTimer(time.Until(end))
			defer timer.Stop()
			late = timer.C
		}
		select {
		case <-ctx.Done():
			return false
		case <-late:
			return false
		case <-news:
		}
	}
}

// follow registers the node whenever it may.
func (r *registration) follow(ctx context.Context) {
	for ctx.Err() == nil {
		r.mu.Lock()
		news, now, wait := r.news, r.now(), time.Duration(-1)
		expired := r.permitted && !r.live()
		if r.started && r.waits && r.live() && !r.away && !r.needsSignIn {
			wait = max(0, r.notBefore.Sub(now))
		}
		if r.permitted && !r.tappedAt.IsZero() && !expired {
			if left := tapAllows - now.Sub(r.tappedAt); wait < 0 || left < wait {
				wait = left
			}
		}
		r.mu.Unlock()
		if expired {
			r.change(r.end)
			continue
		}
		if wait == 0 {
			r.try(ctx)
			continue
		}
		var timer <-chan time.Time
		if wait > 0 {
			timer = time.After(wait)
		}
		select {
		case <-ctx.Done():
		case <-news:
		case <-timer:
		}
	}
}

// outcome is what a try leaves for the next one.
type outcome struct {
	next    string // nextDone, nextAgain, nextAtOnce, nextSignIn or nextEnds
	problem string
}

const (
	nextDone   = "done"
	nextAgain  = "again"
	nextAtOnce = "at-once"
	nextSignIn = "sign-in"
	nextEnds   = "ends"
)

func (r *registration) try(ctx context.Context) {
	r.nodeStays.Lock()
	defer r.nodeStays.Unlock()
	attempt, cancel := context.WithCancel(ctx)
	defer cancel()
	r.change(func() { r.underWay, r.stop, r.problem = true, cancel, "" })
	came := r.attempt(ctx, attempt)
	r.change(func() {
		r.underWay, r.stop = false, nil
		if attempt.Err() != nil && came.next != nextDone && came.next != nextEnds {
			return // Broken off: the app left the front, or the permission ended.
		}
		again := func(problem string) {
			r.notBefore = r.now().Add(againAfter[min(r.failures, len(againAfter)-1)])
			r.failures++
			if r.waits {
				r.problem = problem
			}
		}
		switch came.next {
		case nextAgain:
			again(came.problem)
		case nextAtOnce:
			if r.superseded++; r.superseded > supersededAtOnce {
				again(problemUnreachable)
			}
		case nextSignIn:
			// The permission waits for the account: signedIn goes on with it.
			r.needsSignIn = true
		case nextEnds:
			r.end()
			// A node that came to run meanwhile has nothing left to say of the try.
			if !r.runs {
				r.problem = came.problem
			}
		}
	})
}

// attempt is one try, from the node's own state to a node that runs. ctx ends with the app's departure
// or its permission, whole only with the library.
func (r *registration) attempt(whole, ctx context.Context) outcome {
	session, signedIn := r.signIn.current(ctx)
	if !signedIn {
		return outcome{next: nextSignIn}
	}
	// The app may have been away: what the node is at now comes before anything else.
	if state, err := r.node.look(ctx); err == nil && state != nil {
		r.reported(state)
	}
	r.mu.Lock()
	waits := r.waits
	r.mu.Unlock()
	if !waits {
		return outcome{next: nextDone}
	}
	address := r.newestAddress(ctx)
	if address == "" {
		return outcome{nextAgain, problemUnreachable}
	}
	// Read right before each registration, so a switch turned off or a membership that ended counts at
	// once, also in an app that has run for days.
	if refused := r.allowed(ctx); refused.next != "" {
		return refused
	}

	store := newRegistrationStore(r.signIn.http.Transport)
	defer store.clear()
	r.change(func() { r.walked = true })
	result := registrationWalk{
		controlURL: r.controlURL, address: address, authorization: r.signIn.issuer + authorizationPath, store: store,
		handOver: func(ctx context.Context) walkResult { return r.signIn.handInto(ctx, store) },
		beforeConfirmation: func() (why string) {
			now, still := r.signIn.current(ctx)
			r.change(func() {
				switch {
				case !r.live():
					why = "permission-ended"
				case r.away:
					why = "away"
				case !still || now != session:
					why = "other-session"
				case r.address != address:
					why = "newer-address"
				default:
					r.end()
				}
			})
			return why
		},
	}.run(ctx)
	r.logger.Info("registration: the walk ended", "end", string(result.end), "step", result.step,
		"why", result.reason, "status", result.status)
	return r.outcomeOf(whole, result, address)
}

func (r *registration) outcomeOf(ctx context.Context, result walkResult, address string) outcome {
	if result.sent {
		within := runsAfterUnansweredWithin
		if result.end == walkConfirmed {
			within = runsWithin
			r.change(func() { r.confirmed = true })
		}
		if !r.until(ctx, within, func() bool { return r.runs }) {
			return outcome{nextEnds, problemNotFinished}
		}
	}
	r.mu.Lock()
	runs, newer := r.runs, r.waits && r.address != address
	r.mu.Unlock()
	switch {
	// A registration lives for 15 minutes, and a person may take longer over their sign-in.
	case !runs && result.status == http.StatusGone && result.step == "register":
		r.change(func() { r.gone = address })
		return outcome{next: nextAtOnce}
	case runs:
		// Without a 200 to the app's own confirmation somebody else may have confirmed the node.
		r.change(func() { r.accountUnknown = result.end != walkConfirmed })
		return outcome{next: nextDone}
	// A refusal of an address the node has already replaced says nothing of the newest one.
	case result.end == walkRefused && newer, result.end == walkStopped:
		return outcome{next: nextAtOnce}
	case result.signIn:
		// Lazurio Auth no longer takes the session: a new sign-in goes on with the same permission.
		return outcome{next: nextSignIn}
	case result.end == walkFailed:
		return outcome{nextAgain, problemUnreachable}
	default:
		return outcome{nextEnds, problemRefused}
	}
}

// newestAddress is the one the node reports by itself, or the answer to a request.
func (r *registration) newestAddress(ctx context.Context) string {
	within := ownAddressWithin
	r.mu.Lock()
	if !r.tappedAt.IsZero() {
		within = 0 // The node lost its registration, and gets no address by itself.
	}
	r.mu.Unlock()
	if !r.until(ctx, within, r.settled) {
		r.askForAddress(ctx)
		r.until(ctx, askedAddressWithin, r.settled)
	}
	return r.usable()
}

func (r *registration) askForAddress(ctx context.Context) {
	if err := r.node.requestLogin(ctx); err != nil {
		r.logger.Warn("registration: the node gets no address", "error", redactNetworkAddresses(err.Error()))
	}
}

// allowed reads the person's networks at Lazurio Auth and tells why the app may not register the node,
// or an empty outcome when it may.
func (r *registration) allowed(ctx context.Context) outcome {
	answer, err := r.signIn.networks(ctx)
	switch {
	case errors.Is(err, errSignInAgain):
		return outcome{next: nextSignIn}
	case err != nil:
		r.logger.Warn("registration: networks not read", "error", err)
		return outcome{nextAgain, problemUnreachable}
	case !registrationAllowed(answer.AppRegistration, missingAllowed):
		return outcome{nextEnds, problemSwitchedOff}
	}
	named, personal := 0, false
	origin := originOf(r.controlURL)
	for i, network := range append(answer.Networks, answer.Personal...) {
		if network.Tailnet != r.tailnet {
			continue
		}
		named++
		personal = i >= len(answer.Networks)
		if origin == "" || originOf(network.ControlURL) != origin {
			return outcome{nextEnds, problemNotListed}
		}
	}
	if named != 1 {
		return outcome{nextEnds, problemNotListed}
	}
	r.change(func() { r.personal = personal })
	return outcome{}
}

// needsBrowser tells, after a sign-in and before signedIn, whether only the control server's page can
// register the node, though the app might do it by itself: then the system's window goes on there. A
// node that waits for the person's tap needs nothing yet, and an answer of Lazurio Auth that does not
// come is a matter for the app's own tries.
func (r *registration) needsBrowser(ctx context.Context) bool {
	r.mu.Lock()
	may := r.started && r.waits && r.live()
	r.mu.Unlock()
	if !may {
		return false
	}
	refused := r.allowed(ctx)
	if refused.next != nextEnds {
		return false
	}
	r.change(func() {
		r.end()
		r.problem = refused.problem
	})
	return true
}

// registrationAllowed reads Lazurio Auth's switch: only the literal `true` allows a registration.
func registrationAllowed(value json.RawMessage, missingAllowed bool) bool {
	if value == nil {
		return missingAllowed
	}
	return string(value) == "true"
}

// directory is the part of Lazurio Auth's list of networks a registration needs.
type directory struct {
	Networks, Personal []directoryNetwork
	// Nil when the answer does not hold the switch.
	AppRegistration json.RawMessage
}

type directoryNetwork struct {
	Tailnet    string `json:"tailnet"`
	ControlURL string `json:"controlUrl"`
}

var errNoDirectory = errors.New("no list of networks from Lazurio Auth")

// networks reads the person's networks: one GET with the token only.
func (s *signIn) networks(ctx context.Context) (directory, error) {
	access, err := s.access(ctx, directoryScope)
	if err != nil {
		return directory{}, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, s.issuer+"/lazurio-network-directory/networks", nil)
	if err != nil {
		return directory{}, err
	}
	request.Header.Set("Authorization", "Bearer "+access)
	// By hand, because Go's own reading of a struct takes a name in any case.
	var fields map[string]json.RawMessage
	status, _, err := s.ask(request, &fields)
	var schema string
	switch {
	case err != nil:
		return directory{}, err
	case status == http.StatusUnauthorized:
		return directory{}, errSignInAgain
	case status != http.StatusOK, json.Unmarshal(fields["schema"], &schema) != nil, schema != directorySchema:
		return directory{}, errNoDirectory
	}
	answer := directory{AppRegistration: fields[appRegistrationField]}
	if json.Unmarshal(fields["networks"], &answer.Networks) != nil {
		return directory{}, errNoDirectory
	}
	if personal, found := fields["personalNetworks"]; found && json.Unmarshal(personal, &answer.Personal) != nil {
		return directory{}, errNoDirectory
	}
	return answer, nil
}

// handInto has Lazurio Auth sign the store in with the session of the app.
func (s *signIn) handInto(ctx context.Context, store *registrationStore) walkResult {
	const step = "hand-over"
	access, err := s.access(ctx, handOverScope)
	if errors.Is(err, errSignInAgain) {
		return walkResult{end: walkRefused, step: step, reason: "session", signIn: true}
	}
	if err != nil {
		return walkResult{end: walkFailed, step: step}
	}
	request, err := s.handOverRequest(ctx, access)
	if err != nil {
		return walkResult{end: walkFailed, step: step}
	}
	switch status, _ := store.send(request); status {
	case http.StatusNoContent:
		return walkResult{}
	case http.StatusUnauthorized:
		return walkResult{end: walkRefused, step: step, reason: "answer", status: status, signIn: true}
	default:
		return walkResult{end: walkFailed, step: step, status: status}
	}
}

// deviceCodeOf makes the code the person compares with the one the Admin sees (docs/adr/0011, point 7),
// from the node's current key alone, or "" for anything but a node key: a wrong code would be worse
// than none.
func deviceCodeOf(nodeKey string) string {
	digits, ours := strings.CutPrefix(nodeKey, "nodekey:")
	public, err := hex.DecodeString(digits)
	if !ours || err != nil || len(public) != 32 || digits != strings.ToLower(digits) {
		return ""
	}
	sum := sha256.Sum256(append([]byte("lazurio-device-code-v1:"), public...))
	code := base32.NewEncoding("0123456789ABCDEFGHJKMNPQRSTVWXYZ").WithPadding(base32.NoPadding).EncodeToString(sum[:5])
	return code[:4] + "-" + code[4:]
}
