package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"google.golang.org/protobuf/proto"
	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tsnet"

	"github.com/Lazurio/lazurio-app/helpers/tailnet/internal/nodepolicy"

	tailnetv1 "github.com/Lazurio/lazurio-app/helpers/tailnet/gen/lazurio/app/tailnet/v1"
)

// Nodes holds one tsnet node per tailnet, all running at once, and routes a host name to the node
// whose domains it belongs to. Nothing is routed between tailnets.
type Nodes struct {
	mu     sync.Mutex
	nodes  map[string]*node
	emit   func(*tailnetv1.NodeState)
	logger *slog.Logger
}

type node struct {
	tailnet string
	domains []string
	server  *tsnet.Server
	cancel  context.CancelFunc
	reports *reports
}

// reports remembers what a node last said of itself, so that each change is said once.
type reports struct {
	mu   sync.Mutex
	last *tailnetv1.NodeState
}

// news tells whether state differs from the last one said, and remembers it.
func (r *reports) news(state *tailnetv1.NodeState) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if proto.Equal(r.last, state) {
		return false
	}
	r.last = state
	return true
}

// forget lets the node say its state again, though nothing of it changed.
func (r *reports) forget() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.last = nil
}

// NewNodes makes an empty set of nodes that reports each change of state through emit.
// No node sends its log to Tailscale's log server (disableLogUploads), asks the router to open a
// port (disableRouterPortMapping) or accepts a connection from its tailnet (nodepolicy).
func NewNodes(emit func(*tailnetv1.NodeState), logger *slog.Logger) *Nodes {
	disableLogUploads()
	disableRouterPortMapping()
	nodepolicy.Install()
	return &Nodes{nodes: map[string]*node{}, emit: emit, logger: logger}
}

// addressPattern matches any web address in a log line.
var addressPattern = regexp.MustCompile(`[a-zA-Z][a-zA-Z0-9+.-]*://[^\s"'<>]+`)

// redactAddresses replaces every web address in a line of tsnet's log. tsnet writes a node's
// sign-in address there again and again, and whoever opens that address can register the node
// under their own account, so no address of tsnet's reaches the app's log.
func redactAddresses(line string) string {
	return addressPattern.ReplaceAllString(line, "<address>")
}

// tsnetLogf sends tsnet's log lines to the helper's log at one level, without their addresses.
func tsnetLogf(logger *slog.Logger, level slog.Level) func(format string, args ...any) {
	return func(format string, args ...any) {
		logger.Log(context.Background(), level, redactAddresses(fmt.Sprintf(format, args...)))
	}
}

// normalizeDomain lowercases a DNS suffix and drops its dots at either end.
func normalizeDomain(domain string) string {
	return strings.Trim(strings.ToLower(domain), ".")
}

func validateStart(request *tailnetv1.StartNode) error {
	if request.GetTailnet() == "" {
		return errors.New("a node needs the name of its tailnet")
	}
	control, err := url.Parse(request.GetControlUrl())
	if err != nil || control.Scheme != "https" || control.Host == "" || control.User != nil {
		return errors.New("the control server must be an https:// address without credentials")
	}
	if request.GetHostname() == "" {
		return errors.New("a node needs a hostname")
	}
	if !filepath.IsAbs(request.GetStateDirectory()) {
		return errors.New("the state directory must be an absolute path")
	}
	if len(request.GetDomains()) == 0 {
		return errors.New("a node needs at least one domain of its Environments")
	}
	if len(request.GetStateKey()) != stateKeySize {
		return fmt.Errorf("a node needs its %d-byte state key, and never keeps its state in the clear", stateKeySize)
	}
	for _, domain := range request.GetDomains() {
		if normalized := normalizeDomain(domain); normalized == "" || !strings.Contains(normalized, ".") {
			return fmt.Errorf("%q is not a DNS suffix", domain)
		}
	}
	return nil
}

// Start starts the node of one tailnet and returns its first state. The node reports nothing on
// its own until begin is called, which serve does right after it has sent that first state, so
// the app always receives the reply before any later state.
func (n *Nodes) Start(request *tailnetv1.StartNode) (*tailnetv1.NodeState, func(), error) {
	if err := validateStart(request); err != nil {
		return nil, nil, err
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if _, exists := n.nodes[request.GetTailnet()]; exists {
		return nil, nil, fmt.Errorf("the node of %s already runs", request.GetTailnet())
	}
	domains := make([]string, 0, len(request.GetDomains()))
	for _, domain := range request.GetDomains() {
		domains = append(domains, normalizeDomain(domain))
	}
	for _, other := range n.nodes {
		for _, taken := range other.domains {
			for _, domain := range domains {
				if domain == taken || strings.HasSuffix(domain, "."+taken) || strings.HasSuffix(taken, "."+domain) {
					return nil, nil, fmt.Errorf("%s overlaps %s of the tailnet %s", domain, taken, other.tailnet)
				}
			}
		}
	}
	return n.start(request, domains)
}

// start starts the node of a checked request. Callers hold mu.
func (n *Nodes) start(request *tailnetv1.StartNode, domains []string) (*tailnetv1.NodeState, func(), error) {
	logger := n.logger.With("tailnet", request.GetTailnet())
	if err := os.MkdirAll(request.GetStateDirectory(), 0o700); err != nil {
		return nil, nil, fmt.Errorf("make the state directory: %w", err)
	}
	store, err := openSealedStore(request.GetStateDirectory(), request.GetStateKey())
	if err != nil {
		return nil, nil, fmt.Errorf("open the node's sealed state: %w", err)
	}
	server := &tsnet.Server{
		Dir:        request.GetStateDirectory(),
		Store:      store,
		Hostname:   request.GetHostname(),
		ControlURL: request.GetControlUrl(),
		Logf:       tsnetLogf(logger, slog.LevelDebug),
		UserLogf:   tsnetLogf(logger, slog.LevelInfo),
	}
	ctx, cancel := context.WithCancel(context.Background())
	if err := server.Start(); err != nil {
		cancel()
		return nil, nil, fmt.Errorf("start the node: %w", err)
	}
	if err := shieldsUp(ctx, server); err != nil {
		_ = server.Close()
		cancel()
		return nil, nil, err
	}
	started := &node{
		tailnet: request.GetTailnet(),
		domains: domains,
		server:  server,
		cancel:  cancel,
		reports: &reports{},
	}
	n.nodes[request.GetTailnet()] = started
	begin := func() { go n.watch(ctx, started, logger) }
	return &tailnetv1.NodeState{
		Tailnet: request.GetTailnet(),
		State:   &tailnetv1.NodeState_Starting{Starting: &tailnetv1.Starting{HadNoState: store.hadNone}},
	}, begin, nil
}

// errNoSignInWaits answers a request for the sign-in of a node that waits for none.
var errNoSignInWaits = errors.New("the node waits for no sign-in")

// RequestLogin asks the control server for a sign-in of a node that waits for one, without starting
// the node again. The node then reports its address, also one it reported before. No error carries an
// address. A node that runs keeps its registration: it is never asked to sign in again.
func (n *Nodes) RequestLogin(ctx context.Context, tailnet string) error {
	n.mu.Lock()
	waiting, ok := n.nodes[tailnet]
	n.mu.Unlock()
	if !ok {
		return fmt.Errorf("no node of %s runs", tailnet)
	}
	client, err := waiting.server.LocalClient()
	if err != nil {
		return errors.New(redactAddresses(err.Error()))
	}
	status, err := client.StatusWithoutPeers(ctx)
	if err != nil {
		return errors.New(redactAddresses(err.Error()))
	}
	if !waitsForSignIn(status) {
		return errNoSignInWaits
	}
	waiting.reports.forget()
	if err := client.StartLoginInteractive(ctx); err != nil {
		return errors.New(redactAddresses(err.Error()))
	}
	return nil
}

// watch reports the node's sign-in and its state for as long as the node runs.
func (n *Nodes) watch(ctx context.Context, watched *node, logger *slog.Logger) {
	client, err := watched.server.LocalClient()
	if err != nil {
		logger.Error("no local client for the node", "error", err)
		return
	}
	watcher, err := client.WatchIPNBus(ctx, ipn.NotifyInitialState)
	if err != nil {
		logger.Error("cannot watch the node", "error", err)
		return
	}
	defer func() { _ = watcher.Close() }()
	report := func(state *tailnetv1.NodeState) {
		state.Tailnet = watched.tailnet
		if watched.reports.news(state) {
			n.emit(state)
		}
	}
	for {
		notification, err := watcher.Next()
		if err != nil {
			if ctx.Err() == nil {
				report(&tailnetv1.NodeState{
					State: &tailnetv1.NodeState_Stopped{Stopped: &tailnetv1.Stopped{Reason: redactAddresses(err.Error())}},
				})
			}
			return
		}
		// Only a cue: what the node is at comes from its status. tsnet asks for an interactive login
		// while it starts, and the address it gets may come before this watcher exists, but the status
		// keeps it. A page a control server asks a running node to show (BrowseToURL too) is no sign-in.
		// A node that waited while it ran from its kept map changes no state once it is let in again.
		if notification.State == nil && notification.SelfChange == nil && notification.BrowseToURL == nil &&
			notification.LoginFinished == nil {
			continue
		}
		state, err := n.stateOf(ctx, client)
		if err != nil {
			logger.Error("cannot read the node's status", "error", redactAddresses(err.Error()))
			continue
		}
		if state != nil {
			report(state)
		}
	}
}

func needsLogin(loginURL string) *tailnetv1.NodeState {
	return &tailnetv1.NodeState{
		State: &tailnetv1.NodeState_NeedsLogin{NeedsLogin: &tailnetv1.NeedsLogin{LoginUrl: loginURL}},
	}
}

// waitsForSignIn says whether the control server lets the node in only after a sign-in. A node also
// starts from the network map it kept on disk, and then runs before the control server has said
// anything, also when that server has meanwhile removed it. The sign-in address is what the server
// answers to a node it does not let in, and the status keeps it only until the sign-in is done.
func waitsForSignIn(status *ipnstate.Status) bool {
	return status.BackendState == ipn.NeedsLogin.String() || status.AuthURL != ""
}

// stateOf reads what the node is at now, or nil for a state that says nothing new to the app. A node
// that lost its registration waits for a sign-in without an address, and says so: the app would
// otherwise go on showing it as running.
func (n *Nodes) stateOf(ctx context.Context, client *local.Client) (*tailnetv1.NodeState, error) {
	status, err := client.StatusWithoutPeers(ctx)
	if err != nil {
		return nil, err
	}
	switch {
	case waitsForSignIn(status):
		return needsLogin(status.AuthURL), nil
	case status.BackendState == ipn.Running.String():
		return &tailnetv1.NodeState{State: &tailnetv1.NodeState_Running{Running: runningOf(status)}}, nil
	default:
		return nil, nil
	}
}

// runningOf says how the control server and an Admin know the node: its addresses, its name in the
// tailnet and its current node key.
func runningOf(status *ipnstate.Status) *tailnetv1.Running {
	running := &tailnetv1.Running{}
	for _, address := range status.TailscaleIPs {
		running.Addresses = append(running.Addresses, address.String())
	}
	if self := status.Self; self != nil {
		// The control server's name for the node, which differs from the asked one when another node
		// has it; the first label of its full name.
		running.Name, _, _ = strings.Cut(self.DNSName, ".")
		if running.Name == "" {
			running.Name = self.HostName
		}
		if !self.PublicKey.IsZero() {
			running.NodeKey = self.PublicKey.String()
		}
	}
	return running
}

// DialerFor gives the dialer of the node whose domains the host name belongs to.
func (n *Nodes) DialerFor(hostname string) (DialFunc, bool) {
	name := normalizeDomain(hostname)
	n.mu.Lock()
	defer n.mu.Unlock()
	for _, candidate := range n.nodes {
		for _, domain := range candidate.domains {
			if name == domain || strings.HasSuffix(name, "."+domain) {
				return candidate.server.Dial, true
			}
		}
	}
	return nil, false
}

// Close stops every node.
func (n *Nodes) Close() {
	n.mu.Lock()
	defer n.mu.Unlock()
	for tailnet, candidate := range n.nodes {
		candidate.cancel()
		_ = candidate.server.Close()
		delete(n.nodes, tailnet)
	}
}
