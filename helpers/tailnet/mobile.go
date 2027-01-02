//go:build lazurio_mobile

package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"runtime/debug"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"tailscale.com/net/netmon"
	"tailscale.com/tsnet"

	tailnetv1 "github.com/Lazurio/lazurio-app/helpers/tailnet/gen/lazurio/app/tailnet/v1"
)

// The helper as a library inside the phone app, which cannot start a child process on an iPhone
// and needs none on Android. The library has one entry (runLibrary, exported by mobile_android.go):
// the app hands over the two ends of the same conversation the desktop app has with the helper's
// process, and the same serve, Nodes and Proxy work behind it. Only a build with the tag
// lazurio_mobile holds these files, so the desktop helper does not change by a byte.
//
// What only a phone needs comes over a third pipe, the phone's own events: its networks, which
// Android hides from the library, and each return of the app to the front. It is no part of the
// helper protocol, because the desktop app has nothing to say there. A fourth pipe carries what only a
// phone has to hear: the person's sign-in (mobile_sign_in.go).

// phoneEvent is one JSON object on the pipe of the phone's events.
type phoneEvent struct {
	// The phone's networks after a change; absent when the event is another one.
	Networks *[]phoneInterface `json:"networks"`
	// The interface of the network the system routes through now, or "" without a network.
	DefaultInterface string `json:"defaultInterface"`
	// A folder of the app's for what the library keeps outside a node's state. Only in the first event.
	Directory string `json:"directory"`
	// How long the app was away, when it is back in front.
	AwayMillis *int64 `json:"awayMillis"`
	// The host of the Environment on the screen at that moment, or "" when none is there. The library
	// makes sure that the way to it opens again (mobile_return.go).
	Host string `json:"host"`
	// The app left the front.
	Left bool `json:"left"`
	// The person asked for the sign-in's window.
	SignIn bool `json:"signIn"`
	// A page needs a sign-in and waits for the session's cookies.
	HandOver bool `json:"handOver"`
	// What the library needs to open what it keeps, once the app has it. Only once.
	Open *openEvent `json:"open"`
	// The person's tap that connects this device to every network that waits for it (mobile_networks.go).
	Connect bool `json:"connect"`
	// The name of the network whose control server's own page of this device the person wants.
	OpenNode string `json:"openNode"`
	// The name of the network to which this device is to connect as a new one.
	StartOver string `json:"startOver"`
	// The name of the network whose node failed and is to start again.
	TryAgain string `json:"tryAgain"`
	// The person came to a page where the networks may have changed: the Overview, or one the app knows no
	// network for.
	ReadNetworks bool `json:"readNetworks"`
	// A page hands a sign-in to an Integration over, or something became of it (mobile_integration.go).
	Integration *integrationAsked `json:"integration"`
}

type openEvent struct {
	// The app's own key, which the Keychain or the Keystore keeps.
	Key []byte `json:"key"`
	// The nodes' name, which an Admin sees.
	Hostname string `json:"hostname"`
	// The folder of the one node the app had before it knew an account's networks.
	EarlierNode string `json:"earlierNode"`
}

// phoneInterface is a network's interface as the system describes it to the app.
type phoneInterface struct {
	Name      string   `json:"name"`
	Index     int      `json:"index"`
	MTU       int      `json:"mtu"`
	Addresses []string `json:"addresses"`
}

// awayLongEnough is how long the app has to be away before a return renews the nodes' sockets. The
// system closes or silences the sockets of an app it froze; a glance at another app changes nothing.
const awayLongEnough = 10 * time.Second

// failureProxyLost tells the app that the proxy ended and its port cannot be taken again. The app
// then starts a new conversation, with a new port and a new password.
const failureProxyLost = "proxy_lost"

var (
	// setDefaultInterface tells the node's network monitor which interface the system routes
	// through, where the monitor cannot find it out itself (mobile_android.go).
	setDefaultInterface = func(string) {}
	// routerOf gives the proxy its way to the nodes. The trial's measurement goes in between
	// (mobile_trial.go).
	routerOf = func(way ownWay) Router { return way }
)

// phoneNetworks is the last list of networks the app gave. It is the library's, not a
// conversation's, because the network monitor asks through one function for the whole process.
var phoneNetworks struct {
	mu         sync.Mutex
	interfaces []netmon.Interface
	online     bool
	register   sync.Once
}

// usePhoneNetworks keeps the networks and makes them the ones every node's monitor sees.
func usePhoneNetworks(networks []phoneInterface, defaultInterface string) {
	interfaces := make([]netmon.Interface, 0, len(networks))
	for _, network := range networks {
		interfaces = append(interfaces, network.forMonitor())
	}
	phoneNetworks.mu.Lock()
	phoneNetworks.interfaces, phoneNetworks.online = interfaces, defaultInterface != ""
	phoneNetworks.mu.Unlock()
	setDefaultInterface(defaultInterface)
	phoneNetworks.register.Do(func() {
		netmon.RegisterInterfaceGetter(func() ([]netmon.Interface, error) {
			phoneNetworks.mu.Lock()
			defer phoneNetworks.mu.Unlock()
			return slices.Clone(phoneNetworks.interfaces), nil
		})
	})
}

// phoneOnline tells whether the system routes the app through any network.
func phoneOnline() bool {
	phoneNetworks.mu.Lock()
	defer phoneNetworks.mu.Unlock()
	return phoneNetworks.online
}

// forMonitor describes the interface to the network monitor. An address the monitor could not read
// is left out rather than failing the whole list.
func (p phoneInterface) forMonitor() netmon.Interface {
	addresses := make([]net.Addr, 0, len(p.Addresses))
	for _, text := range p.Addresses {
		prefix, err := netip.ParsePrefix(text)
		if err != nil {
			continue
		}
		addresses = append(addresses, &net.IPNet{
			IP:   prefix.Addr().AsSlice(),
			Mask: net.CIDRMask(prefix.Bits(), prefix.Addr().BitLen()),
		})
	}
	return netmon.Interface{
		Interface: &net.Interface{
			Index: p.Index,
			MTU:   p.MTU,
			Name:  p.Name,
			Flags: net.FlagUp | net.FlagRunning | net.FlagMulticast,
		},
		AltAddrs: addresses,
	}
}

// phoneProxy is the conversation's proxy, which keeps its port and its password for as long as the
// conversation lasts, also after the system took its listening socket away.
type phoneProxy struct {
	mu    sync.Mutex
	proxy *Proxy
	// signIn takes its return on the same port: the app opens this one again after the system took it.
	signIn       *signIn
	integrations *integrations
}

func (p *phoneProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if p.signIn == nil || !p.signIn.take(w, r) {
		p.proxy.ServeHTTP(w, r)
	}
}

// listening knocks on the proxy's port and looks whether this proxy answers. The system would tell
// about the socket itself on Android only: iOS knows no SO_ACCEPTCONN. The knock carries no password,
// because another app may have the port by now.
func (p *phoneProxy) listening() bool {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/", p.proxy.Port()), nil)
	if err != nil {
		return false
	}
	response, err := (&http.Transport{DisableKeepAlives: true}).RoundTrip(request)
	if err != nil {
		return false
	}
	_ = response.Body.Close()
	return response.StatusCode == http.StatusProxyAuthRequired &&
		strings.Contains(response.Header.Get("Proxy-Authenticate"), proxyRealm)
}

// keepListening opens the proxy again on its own port when it no longer listens. Another port
// would not do: the web view's open connections and its cached password belong to this one.
func (p *phoneProxy) keepListening() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.listening() {
		return nil
	}
	port := p.proxy.Port()
	_ = p.proxy.Close()
	listener, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return fmt.Errorf("take the proxy's port again: %w", err)
	}
	server := &http.Server{Handler: p, ReadHeaderTimeout: 10 * time.Second}
	p.proxy.listener, p.proxy.server = listener, server
	go func() { _ = server.Serve(listener) }()
	return nil
}

func (p *phoneProxy) close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	_ = p.proxy.Close()
}

// servers lists the running nodes.
func (n *Nodes) servers() []*tsnet.Server {
	n.mu.Lock()
	defer n.mu.Unlock()
	servers := make([]*tsnet.Server, 0, len(n.nodes))
	for _, candidate := range n.nodes {
		servers = append(servers, candidate.server)
	}
	return servers
}

// serverOf gives the node of the tailnet, or nil when none runs.
func (n *Nodes) serverOf(tailnet string) *tsnet.Server {
	n.mu.Lock()
	defer n.mu.Unlock()
	if candidate, ok := n.nodes[tailnet]; ok {
		return candidate.server
	}
	return nil
}

// networkChanged makes every node look at the phone's networks again and act on what changed.
func (n *Nodes) networkChanged() {
	for _, server := range n.servers() {
		if monitor, ok := server.Sys().NetMon.GetOK(); ok {
			monitor.InjectEvent()
		}
	}
}

// renewConnections makes every node open its sockets again, check its relay and look for a direct
// way to its peers, even though the networks look the same as before the app was away.
func (n *Nodes) renewConnections() {
	for _, server := range n.servers() {
		if socket, ok := server.Sys().MagicSock.GetOK(); ok {
			socket.Rebind()
			socket.ReSTUN("app-in-front")
		}
	}
}

// followPhone applies the phone's events until their pipe ends.
func followPhone(ctx context.Context, events *json.Decoder, nodes *Nodes, account *networks, proxy *phoneProxy, back *wayBack, out *Outbox, logger *slog.Logger) {
	for {
		var event phoneEvent
		if err := events.Decode(&event); err != nil {
			if !errors.Is(err, io.EOF) && !errors.Is(err, os.ErrClosed) {
				logger.Error("cannot read the phone's events", "error", err)
			}
			return
		}
		if event.Networks != nil {
			usePhoneNetworks(*event.Networks, event.DefaultInterface)
			nodes.networkChanged()
		}
		if event.Left {
			back.left()
			account.left()
		}
		if event.SignIn {
			go proxy.signIn.start(ctx)
		}
		if event.HandOver {
			go proxy.signIn.handOver(ctx)
		}
		if event.Open != nil {
			account.open(event.Open.Key, event.Open.Hostname, event.Open.EarlierNode)
			proxy.integrations.recover()
		}
		if event.Connect {
			go account.connect(ctx)
		}
		if event.OpenNode != "" {
			go account.openNode(ctx, event.OpenNode)
		}
		if event.StartOver != "" {
			account.again(event.StartOver, true)
		}
		if event.TryAgain != "" {
			account.again(event.TryAgain, false)
		}
		if event.ReadNetworks {
			account.readForPage()
		}
		if event.Integration != nil {
			proxy.integrations.asked(*event.Integration)
		}
		if event.AwayMillis == nil {
			continue
		}
		if err := proxy.keepListening(); err != nil {
			logger.Error("the proxy is lost", "error", err)
			_ = out.Send(failure(0, failureProxyLost, "the proxy's port is taken"))
			continue
		}
		if time.Duration(*event.AwayMillis)*time.Millisecond >= awayLongEnough {
			nodes.renewConnections()
		} else {
			nodes.networkChanged()
		}
		account.returned()
		proxy.integrations.returned()
		if event.Host != "" {
			back.returned(event.Host)
		}
	}
}

// useDirectory gives the node a place for its own bookkeeping. Without it the node looks through the
// folders of a computer, finds none of them on Android and ends the whole app. Nothing is sent from
// there: nologs.go holds for a phone too.
func useDirectory(directory string) error {
	if directory == "" {
		return nil
	}
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return fmt.Errorf("make the library's folder: %w", err)
	}
	if err := keepCrash(filepath.Join(directory, crashFile)); err != nil {
		return err
	}
	return os.Setenv("TS_LOGS_DIR", directory)
}

// crashFile holds what Go says when an error in the library ends the whole app. The system's own
// report names only the thread that ended it, and a phone throws standard error away. It stays on
// the phone.
const crashFile = "crash"

func keepCrash(path string) error {
	// A few reports are enough.
	flags := os.O_CREATE | os.O_WRONLY | os.O_APPEND
	if found, err := os.Stat(path); err == nil && found.Size() > 1<<20 {
		flags |= os.O_TRUNC
	}
	file, err := os.OpenFile(path, flags, 0o600) //nolint:gosec // The app's own folder.
	if err != nil {
		return fmt.Errorf("open the file for a crash: %w", err)
	}
	defer func() { _ = file.Close() }() // The runtime has a descriptor of its own.
	return debug.SetCrashOutput(file, debug.CrashOptions{})
}

// runLibrary has one whole conversation with the app: it starts nothing in a build without the
// tags of harden.go, then waits for the phone's networks, because a node that starts without them
// finds no way out, and then serves in and out exactly as main does. It never calls
// closeInheritedFDs: the open descriptors of this process are the app's. It returns when the app
// ends the conversation, with every node and the proxy stopped.
func runLibrary(in io.Reader, out io.Writer, phone io.Reader, said io.Writer, logger *slog.Logger) error {
	if err := checkBuild(missingOmissions()); err != nil {
		return err
	}
	events := json.NewDecoder(phone)
	var first phoneEvent
	if err := events.Decode(&first); err != nil {
		return fmt.Errorf("read the phone's networks: %w", err)
	}
	if first.Networks == nil {
		return errors.New("the phone's first event must be its networks")
	}
	usePhoneNetworks(*first.Networks, first.DefaultInterface)
	if err := useDirectory(first.Directory); err != nil {
		return err
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	outbox := NewOutbox(out)
	person := newSignIn(first.Directory, said, logger)
	account := person.networks
	nodes := NewNodes(account.reported, logger)
	account.host = ownNodes{nodes}
	defer nodes.Close()
	way := ownWay{nodes: nodes, waits: account.waitsForPerson}
	started, err := StartProxy(routerOf(way), logger)
	if err != nil {
		return err
	}
	person.port = started.Port()
	integrations := newIntegrations(person, way, logger)
	proxy := &phoneProxy{proxy: started, signIn: person, integrations: integrations}
	started.server.Handler = proxy // Nobody knows the port yet.
	defer proxy.close()
	back := &wayBack{
		nodes: nodes, proxy: proxy, online: phoneOnline, logger: logger, patience: reachPatience,
		stays: account.stays, open: account.wayOpen,
	}
	defer back.close()
	endpoint := &tailnetv1.ProxyEndpoint{
		Host:     "127.0.0.1",
		Port:     started.Port(),
		Username: started.username,
		Password: started.password,
	}
	defer integrations.close() // While the nodes and the proxy still run.
	go account.follow(ctx)
	go followPhone(ctx, events, nodes, account, proxy, back, outbox, logger)
	return serve(bufio.NewReader(in), outbox, version, nodesOfTheAccount{}, endpoint)
}

// nodesOfTheAccount serves the requests for nodes, which only the desktop's app makes: a phone's library
// knows the networks itself.
type nodesOfTheAccount struct{}

var errNodesOfTheAccount = errors.New("the library starts the nodes of the person's account itself")

func (nodesOfTheAccount) Start(*tailnetv1.StartNode) (*tailnetv1.NodeState, func(), error) {
	return nil, nil, errNodesOfTheAccount
}

func (nodesOfTheAccount) RequestLogin(context.Context, string) error { return errNodesOfTheAccount }

// runLibraryOn runs a conversation over descriptors the app gave away, and closes them after it.
// The log goes to standard error like the desktop helper's, which a phone throws away.
func runLibraryOn(in, out, phone, said int) int {
	logger := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	files := make([]*os.File, 0, 4)
	for _, fd := range []int{in, out, phone, said} {
		// Only a non-blocking descriptor lets Close end a read that waits on it.
		if err := syscall.SetNonblock(fd, true); err != nil {
			logger.Error("library stopped", "error", err)
			return 1
		}
		file := os.NewFile(uintptr(fd), "app") //nolint:gosec // A descriptor is never negative here.
		defer func() { _ = file.Close() }()
		files = append(files, file)
	}
	if err := runLibrary(files[0], files[1], files[2], files[3], logger); err != nil {
		logger.Error("library stopped", "error", err)
		return 1
	}
	return 0
}
