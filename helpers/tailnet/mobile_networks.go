//go:build lazurio_mobile

package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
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

// The networks of the person's account on a phone (docs/adr/0008, docs/adr/0010, point 5), for both
// phones in one place. The person signs in, the library reads which networks the account has, and then
// runs a node for each. Every network has a registration, a key, a folder and a cookie store of its own.
//
// What belongs to an account follows docs/adr/0003, point 5: a session that ends by itself stops the
// nodes and removes nothing; another account's sign-in removes every node and key of the one before.

const (
	networksKey = ipn.StateKey("networks")
	// networksDirectory holds a folder for the account and in it one for each node, in the library's own.
	networksDirectory = "networks"

	// stopWithin is how long a node has to stop before its folder may go or it may start again.
	stopWithin = 10 * time.Second
	// readApart keeps the reads for pages apart.
	readApart = 10 * time.Second
	// readAgainAfterAway is how old the list may be when the person comes back to the app.
	readAgainAfterAway = 10 * time.Minute
)

// readAgainAfter are the waits after a sign-in, a start and an entry into the Overview: a new member
// reaches Lazurio Auth only once the Overview read its catalog, which may be any time.
var readAgainAfter = []time.Duration{time.Minute, 9 * time.Minute}

// networksEvent is all the app knows of the networks. It hears the whole of it after each change.
type networksEvent struct {
	// Nobody is signed in, so no network runs.
	SignedOut bool `json:"signedOut"`
	// A complete list was read, now or earlier.
	Listed bool `json:"listed"`
	// Without a list: why, or "" while it is being read.
	Problem  string         `json:"problem,omitempty"`
	Networks []networkEvent `json:"networks"`
}

type networkEvent struct {
	Name    string   `json:"name"`
	Domains []string `json:"domains"`
	// "starting", "waits" (for its registration, which Device tells more of), "running" or "failed".
	Node string `json:"node"`
	// Why the node failed: "key" or "stopped".
	Failure string       `json:"failure,omitempty"`
	Device  *deviceEvent `json:"device,omitempty"`
}

const (
	nodeStarting = "starting"
	nodeWaits    = "waits"
	nodeRuns     = "running"
	nodeFailed   = "failed"

	failureKey     = "key"
	failureStopped = "stopped"
)

// savedNetworks is what the library keeps of the networks, sealed beside the session.
type savedNetworks struct {
	// The fingerprint of the account all of it belongs to.
	Owner string `json:"owner"`
	// A complete list was read, so an empty one says that the account has no network.
	Listed   bool            `json:"listed"`
	Networks []listedNetwork `json:"networks"`
	// The keys of the nodes' states by the nodes' folders. One stays when its network leaves the list: the
	// same device comes back with the network.
	Keys map[string][]byte `json:"keys"`
}

// nodeHost starts and stops the nodes; ownNodes is the real one.
type nodeHost interface {
	start(network listedNetwork, hostname, folder string, key []byte) (node registrationNode, begin func(), hadNoState bool, err error)
	// lead leads the domains of the running nodes anew.
	lead(networks []listedNetwork)
	// stop ends a node and tells whether it did in time.
	stop(tailnet string) bool
}

type ownNodes struct{ nodes *Nodes }

func (o ownNodes) start(network listedNetwork, hostname, folder string, key []byte) (registrationNode, func(), bool, error) {
	state, begin, err := o.nodes.Start(&tailnetv1.StartNode{
		Tailnet: network.Tailnet, ControlUrl: network.ControlURL, Hostname: hostname, StateDirectory: folder,
		Domains: network.Domains, StateKey: key,
	})
	if err != nil {
		return nil, nil, false, err
	}
	return ownNode{o.nodes, network.Tailnet}, begin, state.GetStarting().GetHadNoState(), nil
}

func (o ownNodes) lead(networks []listedNetwork) {
	o.nodes.mu.Lock()
	defer o.nodes.mu.Unlock()
	for _, network := range networks {
		if running := o.nodes.nodes[network.Tailnet]; running != nil {
			running.domains = network.Domains
		}
	}
}

func (o ownNodes) stop(tailnet string) bool {
	o.nodes.mu.Lock()
	leaving := o.nodes.nodes[tailnet]
	delete(o.nodes.nodes, tailnet)
	o.nodes.mu.Unlock()
	return leaving == nil || leaving.stop(stopWithin)
}

// member is a network that runs.
type member struct {
	network      listedNetwork
	registration *registration
	end          context.CancelFunc
	failure      string
	// added is set for a new device in a network that came to an account's list later: the person is told.
	added bool
}

// sameAs tells whether a device in the one network is the same as in the other.
func (l listedNetwork) sameAs(other listedNetwork) bool {
	return l.Tailnet == other.Tailnet && l.ControlURL == other.ControlURL
}

// networkFor gives the network whose domains the host belongs to.
func networkFor(networks []listedNetwork, host string) (listedNetwork, bool) {
	name := normalizeDomain(host)
	for _, network := range networks {
		if slices.ContainsFunc(network.Domains, func(domain string) bool { return within(name, domain) }) {
			return network, true
		}
	}
	return listedNetwork{}, false
}

// networks looks after them. Only its own goroutine (follow) starts and stops nodes and takes lists.
type networks struct {
	signIn *signIn
	host   nodeHost
	logger *slog.Logger
	now    func() time.Time
	// changes hears which networks there will be, before a node stops or its domains go elsewhere, and
	// again after it.
	changes func(wanted []listedNetwork)

	sayMu sync.Mutex
	said  string

	mu sync.Mutex
	// news is closed and replaced when there is something to do.
	news chan struct{}
	work []func(context.Context)

	opened   bool
	hostname string
	// earlier is the folder of the one node the app had before it knew an account's networks.
	earlier   string
	signedOut bool
	// forms is set when Lazurio Auth offers the app no sign-in at all: the pages sign in by forms of their
	// own, and the networks stay unknown.
	forms   bool
	saved   savedNetworks
	members map[string]*member
	// expected are the networks whose nodes run or are about to. The app hears of them all from the first
	// word on: the web view asks their names, and no others, by way of the proxy.
	expected []listedNetwork

	away    bool
	reading bool
	// readAt is when the list is to be read next, zero for never; waits are those after it.
	readAt   time.Time
	waits    []time.Duration
	lastRead time.Time
	failures int
	problem  string
}

func newNetworks(person *signIn, logger *slog.Logger) *networks {
	return &networks{
		signIn: person, logger: logger, news: make(chan struct{}), members: map[string]*member{}, signedOut: true,
		changes: func([]listedNetwork) {},
		// Without the monotonic part, which stands still while a phone sleeps.
		now: func() time.Time { return time.Now().Round(0) },
	}
}

// change applies a change under mu and wakes follow.
func (n *networks) change(apply func()) {
	n.mu.Lock()
	defer n.mu.Unlock()
	apply()
	close(n.news)
	n.news = make(chan struct{})
}

// do has follow do the work, in order.
func (n *networks) do(work func(context.Context)) { n.change(func() { n.work = append(n.work, work) }) }

func (n *networks) follow(ctx context.Context) {
	for ctx.Err() == nil {
		n.mu.Lock()
		news := n.news
		var next func(context.Context)
		wait := time.Duration(-1)
		if len(n.work) > 0 {
			next, n.work = n.work[0], n.work[1:]
		} else if n.opened && !n.signedOut && !n.away && !n.reading && !n.readAt.IsZero() {
			wait = max(0, n.readAt.Sub(n.now()))
		}
		if wait == 0 {
			n.reading, n.readAt = true, time.Time{}
		}
		n.mu.Unlock()
		switch {
		case next != nil:
			next(ctx)
			continue
		case wait == 0:
			go n.read(ctx)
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

// readSoon reads the list now, and again after readAgainAfter.
func (n *networks) readSoon() {
	n.change(func() { n.readAt, n.waits, n.failures = n.now(), readAgainAfter, 0 })
}

// readForPage is readSoon for a page the person came to, but not twice within moments.
func (n *networks) readForPage() {
	n.change(func() {
		n.readAt, n.waits = n.now(), readAgainAfter
		if again := n.lastRead.Add(readApart); again.After(n.readAt) {
			n.readAt = again
		}
	})
}

// readNext plans the next read; the caller holds mu.
func (n *networks) readNext(failed bool) {
	switch {
	case !n.readAt.IsZero(): // Somebody asked meanwhile.
	// Without a list the person gets nowhere, so the app tries again and again.
	case failed && !n.saved.Listed:
		n.readAt = n.now().Add(againAfter[min(n.failures, len(againAfter)-1)])
		n.failures++
	case len(n.waits) > 0:
		n.readAt, n.waits = n.now().Add(n.waits[0]), n.waits[1:]
	}
}

// read asks Lazurio Auth for the list; follow takes the answer.
func (n *networks) read(ctx context.Context) {
	session, _ := n.signIn.current(ctx)
	answer, err := n.signIn.readDirectory(ctx)
	n.do(func(ctx context.Context) {
		now, signedIn := n.signIn.current(ctx)
		var later bool
		n.mu.Lock()
		n.reading = false
		if !signedIn || now != session {
			// The list is of a sign-in that is over.
			n.mu.Unlock()
			return
		}
		if err != nil {
			n.problem = problemUnreachable
			if errors.Is(err, errListRefused) {
				n.problem = problemRefused
			}
			n.logger.Warn("networks: the list is not read", "error", err)
			n.readNext(true)
			n.mu.Unlock()
			n.say()
			return
		}
		n.lastRead = n.now()
		later = n.saved.Listed
		n.mu.Unlock()
		if !n.take(answer.networks) {
			n.change(func() {
				n.problem = problemUnreachable
				n.readNext(true)
			})
			n.say()
			return
		}
		n.change(func() {
			n.problem, n.failures = "", 0
			n.readNext(false)
		})
		n.reconcile(ctx, later)
	})
}

// take keeps the list and tells whether it did: one that cannot be kept is not used.
func (n *networks) take(listed []listedNetwork) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.saved.Listed && slices.EqualFunc(n.saved.Networks, listed, listedNetwork.equal) {
		return true
	}
	next := n.saved
	next.Listed, next.Networks = true, listed
	return n.keep(next)
}

// keep writes what is to be kept and uses it only then; the caller holds mu.
func (n *networks) keep(next savedNetworks) bool {
	data, err := json.Marshal(next) //nolint:gosec // The store seals it.
	if err == nil {
		err = errNoStore
		if n.signIn.store != nil {
			err = n.signIn.store.WriteState(networksKey, data)
		}
	}
	if err != nil {
		n.logger.Error("networks: not kept", "error", err)
		return false
	}
	n.saved = next
	return true
}

// open begins once the app gave the key: with the account's networks when somebody is signed in.
func (n *networks) open(key []byte, hostname, earlier string) {
	n.signIn.open(key)
	kept := n.signIn.read()
	n.do(func(ctx context.Context) {
		n.mu.Lock()
		if n.opened {
			n.mu.Unlock()
			return
		}
		n.opened, n.hostname, n.earlier, n.signedOut = true, hostname, earlier, kept.RefreshToken == ""
		found := false
		if n.signIn.store != nil {
			data, err := n.signIn.store.ReadState(networksKey)
			found = err == nil && json.Unmarshal(data, &n.saved) == nil
		}
		if !found {
			n.saved = savedNetworks{}
			if kept.Account != someElse {
				n.saved.Owner = kept.Account
			}
			n.adopt(key)
		}
		if !n.moveEarlier(key) && found {
			// It was not taken over: nobody registered it, or it is of another account.
			if err := os.RemoveAll(n.earlier); err != nil {
				n.logger.Error("networks: the earlier node stays", "error", err)
			}
		}
		n.mu.Unlock()
		n.clean()
		if kept.RefreshToken != "" {
			n.readSoon()
		}
		n.reconcile(ctx, false)
	})
}

// adopt takes the node over that the app had before it knew an account's networks, with its approval,
// when the account is known. Its network is the account's list until the first one is read. The caller
// holds mu.
func (n *networks) adopt(key []byte) {
	if n.saved.Owner == "" {
		return
	}
	control := originOf(controlOfState(n.earlier, key))
	suffix := controlServerSuffix(control)
	if suffix == "" {
		return
	}
	name, _, _ := strings.Cut(suffix, ".")
	network := listedNetwork{Tailnet: name, ControlURL: control, Domains: []string{suffix}}
	next := n.saved
	next.Listed, next.Networks = true, []listedNetwork{network}
	next.Keys = map[string][]byte{nodeFolder(network): key}
	if n.keep(next) {
		n.logger.Info("networks: the earlier node is taken over")
	}
}

// moveEarlier puts the earlier node, the one sealed with the app's own key, where adopt said it belongs,
// also after a start that was cut off in between, and tells whether it has a place. The caller holds mu.
func (n *networks) moveEarlier(key []byte) bool {
	if !exists(n.earlier) {
		return true
	}
	for folder, kept := range n.saved.Keys {
		to := filepath.Join(n.accountFolder(), folder)
		if !bytes.Equal(kept, key) || exists(to) {
			continue
		}
		err := os.MkdirAll(filepath.Dir(to), 0o700)
		if err == nil {
			err = os.Rename(n.earlier, to)
		}
		if err != nil {
			n.logger.Error("networks: the earlier node stays where it was", "error", err)
		}
		return true
	}
	return false
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return path != "" && err == nil
}

// controlOfState reads from a node's sealed state which control server the node belongs to, or "".
func controlOfState(folder string, key []byte) string {
	if !exists(filepath.Join(folder, sealedStateFile)) {
		return ""
	}
	store, err := openSealedStore(folder, key)
	if err != nil {
		return ""
	}
	var profiles map[string]struct{ ControlURL string }
	data, err := store.ReadState(ipn.KnownProfilesStateKey)
	if err != nil || json.Unmarshal(data, &profiles) != nil || len(profiles) != 1 {
		return ""
	}
	for _, profile := range profiles {
		return profile.ControlURL
	}
	return ""
}

// accountFolder holds the nodes of the account; the caller holds mu.
func (n *networks) accountFolder() string {
	return filepath.Join(n.signIn.directory, networksDirectory, n.saved.Owner[:min(16, len(n.saved.Owner))])
}

// nodeFolder names a node's folder: a network that moves to another control server gets another node.
func nodeFolder(network listedNetwork) string {
	sum := sha256.Sum256([]byte(network.ControlURL))
	return network.Tailnet + "-" + hex.EncodeToString(sum[:4])
}

// clean removes the nodes of every account but the one that owns the networks. Their keys are gone
// already, so what a full disk or a stuck node leaves here opens nothing and goes at the next start.
func (n *networks) clean() {
	n.mu.Lock()
	owner, mine := n.saved.Owner, filepath.Base(n.accountFolder())
	n.mu.Unlock()
	if owner == "" || n.signIn.directory == "" {
		return
	}
	folder := filepath.Join(n.signIn.directory, networksDirectory)
	entries, _ := os.ReadDir(folder)
	for _, entry := range entries {
		if entry.Name() != mine {
			if err := os.RemoveAll(filepath.Join(folder, entry.Name())); err != nil {
				n.logger.Error("networks: a folder of another account stays", "error", err)
			}
		}
	}
}

// belongTo is called for each sign-in before its session counts. For another account it removes the keys
// and the list of the one before and ends its registrations at once; its nodes follow. An account that
// cannot be compared counts as another.
func (n *networks) belongTo(account string) error {
	n.mu.Lock()
	if !n.opened {
		n.mu.Unlock()
		return errNoStore
	}
	if n.saved.Owner == account {
		n.mu.Unlock()
		return nil
	}
	if !n.keep(savedNetworks{Owner: account}) {
		n.mu.Unlock()
		return errors.New("the networks of the account before stay")
	}
	before := make([]*member, 0, len(n.members))
	for _, member := range n.members {
		before = append(before, member)
	}
	n.mu.Unlock()
	for _, member := range before {
		member.registration.over()
	}
	n.do(func(context.Context) {
		n.stopAll()
		n.clean()
		n.mu.Lock()
		earlier := n.earlier
		n.mu.Unlock()
		if exists(earlier) {
			if err := os.RemoveAll(earlier); err != nil {
				n.logger.Error("networks: the earlier node stays", "error", err)
			}
		}
	})
	return nil
}

// signedIn goes on with the account's networks after a sign-in, from the last list and then a new one.
func (n *networks) signedIn() {
	n.change(func() { n.signedOut, n.forms, n.problem = false, false, "" })
	for _, registration := range n.registrations() {
		registration.signedIn()
	}
	n.readSoon()
	n.do(func(ctx context.Context) { n.reconcile(ctx, false) })
}

// withoutSignIn is called when Lazurio Auth offers the app no sign-in of its own.
func (n *networks) withoutSignIn() {
	n.change(func() { n.forms, n.problem = true, problemUnreachable })
	n.say()
}

// ended stops the nodes once Lazurio Auth no longer takes the session. Nothing is removed: the same
// account's next sign-in starts the same devices.
func (n *networks) ended() {
	n.do(func(ctx context.Context) {
		if _, signedIn := n.signIn.current(ctx); signedIn {
			return
		}
		n.change(func() { n.signedOut, n.readAt = true, time.Time{} })
		n.stopAll()
		n.say()
	})
}

// stopAll stops every node.
func (n *networks) stopAll() {
	n.mu.Lock()
	names := make([]string, 0, len(n.members))
	for name := range n.members {
		names = append(names, name)
	}
	n.expected = nil
	n.mu.Unlock()
	n.changes(nil)
	n.stop(names)
	n.changes(nil)
}

// stop stops the nodes of the networks, all at once, and tells whether each did in time.
func (n *networks) stop(names []string) bool {
	var stopping sync.WaitGroup
	var stuck atomic.Bool
	for _, name := range names {
		n.mu.Lock()
		leaving := n.members[name]
		delete(n.members, name)
		n.mu.Unlock()
		if leaving == nil {
			continue
		}
		leaving.registration.over()
		leaving.end()
		stopping.Go(func() {
			if !n.host.stop(name) {
				n.logger.Warn("networks: a node does not stop")
				stuck.Store(true)
			}
		})
	}
	stopping.Wait()
	return !stuck.Load()
}

// reconcile makes the running nodes those of the account's list. Each network of the list runs, because
// a node that only waits costs a phone 2 to 3 MB (apps/mobile/README.md, "Several networks").
func (n *networks) reconcile(ctx context.Context, later bool) {
	n.mu.Lock()
	var wanted []listedNetwork
	if n.opened && !n.signedOut {
		wanted = n.saved.Networks
	}
	var leaving []string
	for name, member := range n.members {
		if !slices.ContainsFunc(wanted, func(network listedNetwork) bool {
			return network.Tailnet == name && network.sameAs(member.network)
		}) {
			leaving = append(leaving, name)
		}
	}
	n.expected = slices.DeleteFunc(n.expected, func(network listedNetwork) bool {
		return slices.Contains(leaving, network.Tailnet)
	})
	n.mu.Unlock()
	n.changes(wanted)
	n.stop(leaving)

	n.host.lead(wanted)
	n.mu.Lock()
	n.expected = slices.Clone(wanted)
	n.mu.Unlock()
	for _, network := range wanted {
		n.mu.Lock()
		running := n.members[network.Tailnet]
		if running != nil {
			running.network = network
		}
		n.mu.Unlock()
		if running != nil {
			running.registration.isPersonal(network.Personal)
			continue
		}
		n.start(ctx, network, later)
	}
	n.changes(wanted)
	n.say()
}

// start starts the node of a network, with a key of its own.
func (n *networks) start(ctx context.Context, network listedNetwork, later bool) {
	started := &member{network: network, registration: newRegistration(n.signIn, n.logger, n.say)}
	started.registration.now = n.now
	started.registration.isPersonal(network.Personal)
	followed, end := context.WithCancel(ctx)
	started.end = end
	n.mu.Lock()
	n.members[network.Tailnet] = started
	folder := nodeFolder(network)
	key := n.saved.Keys[folder]
	if key == nil {
		key = make([]byte, stateKeySize)
		_, _ = rand.Read(key) // It never fails: Go ends the process instead.
		next := n.saved
		next.Keys = map[string][]byte{folder: key}
		for other, kept := range n.saved.Keys {
			next.Keys[other] = kept
		}
		if !n.keep(next) {
			started.failure = failureStopped
			n.mu.Unlock()
			return
		}
	}
	path, hostname, away := filepath.Join(n.accountFolder(), folder), n.hostname, n.away
	n.mu.Unlock()
	if away {
		started.registration.left()
	}

	node, begin, hadNoState, err := n.host.start(network, hostname, path, key)
	if err != nil {
		n.logger.Error("networks: a node did not start", "error", redactNetworkAddresses(err.Error()))
		n.mu.Lock()
		started.failure = failureStopped
		if errors.Is(err, errStateUnreadable) {
			started.failure = failureKey
		}
		n.mu.Unlock()
		return
	}
	n.mu.Lock()
	started.added = later && hadNoState
	n.mu.Unlock()
	started.registration.begin(node, network.Tailnet, network.ControlURL, hadNoState)
	go started.registration.follow(followed)
	begin()
}

// again starts a network's node once more; over makes another device of it, as the person wished.
func (n *networks) again(tailnet string, over bool) {
	n.do(func(ctx context.Context) {
		n.mu.Lock()
		running := n.members[tailnet]
		if running == nil || (!over && running.failure == "") {
			n.mu.Unlock()
			return
		}
		network := running.network
		folder := nodeFolder(network)
		path := filepath.Join(n.accountFolder(), folder)
		n.mu.Unlock()
		// A node that does not stop could write its old state into the folder of the new one.
		if stopped := n.stop([]string{tailnet}); over && stopped {
			n.mu.Lock()
			next := n.saved
			next.Keys = map[string][]byte{}
			for other, kept := range n.saved.Keys {
				if other != folder {
					next.Keys[other] = kept
				}
			}
			kept := n.keep(next)
			n.mu.Unlock()
			if kept {
				if err := os.RemoveAll(path); err != nil {
					n.logger.Error("networks: a node's state stays", "error", err)
				}
			}
		}
		n.start(ctx, network, false)
		n.say()
	})
}

// reported takes what a node says of itself.
func (n *networks) reported(state *tailnetv1.NodeState) {
	n.mu.Lock()
	running := n.members[state.GetTailnet()]
	if running != nil && state.GetStopped() != nil {
		running.failure = failureStopped
	}
	n.mu.Unlock()
	if running != nil {
		running.registration.reported(state)
	}
}

// registrationOf gives the registration of a network, or nil.
func (n *networks) registrationOf(tailnet string) *registration {
	n.mu.Lock()
	defer n.mu.Unlock()
	if running := n.members[tailnet]; running != nil {
		return running.registration
	}
	return nil
}

func (n *networks) registrations() []*registration {
	n.mu.Lock()
	defer n.mu.Unlock()
	all := make([]*registration, 0, len(n.members))
	for _, member := range n.members {
		all = append(all, member.registration)
	}
	return all
}

// connect is the person's tap. It serves every network that waits for one, reads a list that is missing,
// and signs in whoever has to.
func (n *networks) connect(ctx context.Context) {
	for _, registration := range n.registrations() {
		registration.tap()
	}
	n.mu.Lock()
	listed := n.saved.Listed
	n.mu.Unlock()
	if _, signedIn := n.signIn.current(ctx); !signedIn {
		n.signIn.start(ctx)
	} else if !listed {
		n.change(func() { n.problem = "" })
		n.say()
		n.readSoon()
	}
}

// openNode opens the control server's own page of a network's device, the last way to register it.
func (n *networks) openNode(ctx context.Context, tailnet string) {
	if registration := n.registrationOf(tailnet); registration != nil {
		if address := registration.leaveApp(ctx); address != "" {
			n.signIn.say(libraryEvent{Open: address})
		}
	}
}

// stays gives what is held while the node of the host is being registered, or nil without one.
func (n *networks) stays(host string) *sync.Mutex {
	if registration := n.registrationOf(n.tailnetOf(host)); registration != nil {
		return &registration.nodeStays
	}
	return nil
}

// wayOpen tells the app that the way to the host is open again after a return.
func (n *networks) wayOpen(host string) {
	if tailnet := n.tailnetOf(host); tailnet != "" {
		n.signIn.say(libraryEvent{WayOpen: tailnet})
	}
}

// tailnetOf names the network whose domains the host belongs to, or gives "".
func (n *networks) tailnetOf(host string) string {
	network, _ := n.networkOf(host)
	return network.Tailnet
}

// networkOf gives the running network whose domains the host belongs to.
func (n *networks) networkOf(host string) (listedNetwork, bool) {
	n.mu.Lock()
	defer n.mu.Unlock()
	running := make([]listedNetwork, 0, len(n.members))
	for _, member := range n.members {
		running = append(running, member.network)
	}
	return networkFor(running, host)
}

// windowElsewhere is called when the system's window gets another page than the control server's: no node
// closes it any more.
func (n *networks) windowElsewhere() {
	for _, registration := range n.registrations() {
		registration.change(func() { registration.outside = false })
	}
}

// left and returned follow the app: nothing is read or registered while it is away.
func (n *networks) left() {
	n.change(func() { n.away = true })
	for _, registration := range n.registrations() {
		registration.left()
	}
}

func (n *networks) returned() {
	n.change(func() {
		n.away = false
		if !n.lastRead.IsZero() && n.now().Sub(n.lastRead) >= readAgainAfterAway {
			n.readAt = n.now()
		}
	})
	for _, registration := range n.registrations() {
		registration.returned()
	}
}

// waitsForPerson tells whether only the person can bring the network's node in, so that nobody has to
// wait for it.
func (n *networks) waitsForPerson(tailnet string) bool {
	registration := n.registrationOf(tailnet)
	return registration != nil && registration.waitsForPerson()
}

// say tells the app what changed.
func (n *networks) say() {
	n.sayMu.Lock()
	defer n.sayMu.Unlock()
	n.mu.Lock()
	if !n.opened {
		n.mu.Unlock()
		return
	}
	event := networksEvent{SignedOut: n.signedOut && !n.forms, Listed: n.saved.Listed, Networks: []networkEvent{}}
	if !event.Listed {
		event.Problem = n.problem
	}
	var joined []string
	for name, member := range n.members {
		one := networkEvent{Name: name, Domains: member.network.Domains}
		device, waits, runs := member.registration.seen()
		switch {
		case member.failure != "":
			one.Node, one.Failure = nodeFailed, member.failure
		case runs:
			one.Node, one.Device = nodeRuns, &device
			if member.added {
				member.added = false
				joined = append(joined, name)
			}
		case waits:
			one.Node, one.Device = nodeWaits, &device
		default:
			one.Node = nodeStarting
		}
		event.Networks = append(event.Networks, one)
	}
	for _, network := range n.expected {
		if n.members[network.Tailnet] == nil {
			event.Networks = append(event.Networks, networkEvent{Name: network.Tailnet, Domains: network.Domains, Node: nodeStarting})
		}
	}
	n.mu.Unlock()
	slices.SortFunc(event.Networks, func(a, b networkEvent) int { return strings.Compare(a.Name, b.Name) })
	text, err := json.Marshal(event)
	if err != nil || string(text) == n.said {
		return
	}
	n.said = string(text)
	n.signIn.say(libraryEvent{Networks: &event})
	slices.Sort(joined)
	for _, name := range joined {
		n.signIn.say(libraryEvent{Joined: name})
	}
}
