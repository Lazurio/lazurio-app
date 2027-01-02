//go:build lazurio_mobile

package main

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"tailscale.com/derp/derpserver"
	"tailscale.com/net/netmon"
	"tailscale.com/net/netns"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"

	tailnetv1 "github.com/Lazurio/lazurio-app/helpers/tailnet/gen/lazurio/app/tailnet/v1"
)

// The Environment of the test tailnet and a name in it whose address nobody has.
const (
	returnDomain   = "example.lazurio.io"
	returnHost     = "chat." + returnDomain
	returnDownHost = "down." + returnDomain
)

// startTailnet runs a tailnet on this computer with one Environment that takes connections on port
// 443, and lets in whoever comes.
func startTailnet(t *testing.T) *testcontrol.Server {
	t.Helper()
	t.Setenv("TS_LOGS_DIR", t.TempDir())
	netns.SetEnabled(false)
	t.Cleanup(func() { netns.SetEnabled(true) })
	netmon.RegisterInterfaceGetter(nil)
	control := &testcontrol.Server{
		DERPMap:        startRelay(t),
		DNSConfig:      &tailcfg.DNSConfig{Proxied: true},
		MagicDNSDomain: returnDomain,
		Logf:           logger.Discard,
	}
	control.HTTPTestServer = httptest.NewUnstartedServer(control)
	control.HTTPTestServer.Start()
	t.Cleanup(control.HTTPTestServer.Close)
	environment := startTailnetNode(t, control, "environment")
	listener, err := environment.Listen("tcp", ":443")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() { _, _ = io.Copy(conn, conn); _ = conn.Close() }()
		}
	}()
	address, _ := environment.TailscaleIPs()
	control.SetDNSConfig(&tailcfg.DNSConfig{Proxied: true, ExtraRecords: []tailcfg.DNSRecord{
		{Name: returnHost, Value: address.String()},
		{Name: returnDownHost, Value: "100.99.99.99"},
	}})
	return control
}

// startRelay runs the relay the nodes find each other through.
func startRelay(t *testing.T) *tailcfg.DERPMap {
	t.Helper()
	relay := derpserver.New(key.NewNode(), logger.Discard)
	server := httptest.NewUnstartedServer(derpserver.Handler(relay))
	server.Config.TLSNextProto = map[string]func(*http.Server, *tls.Conn, http.Handler){}
	server.StartTLS()
	t.Cleanup(func() { _ = relay.Close(); server.CloseClientConnections(); server.Close() })
	return &tailcfg.DERPMap{Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{
		1: {RegionID: 1, RegionCode: "test", Nodes: []*tailcfg.DERPNode{{
			Name: "t1", RegionID: 1, HostName: "127.0.0.1", IPv4: "127.0.0.1", IPv6: "none", STUNPort: -1,
			DERPPort: server.Listener.Addr().(*net.TCPAddr).Port, InsecureForTests: true,
		}}},
	}}
}

func startTailnetNode(t *testing.T, control *testcontrol.Server, name string) *tsnet.Server {
	t.Helper()
	directory := t.TempDir()
	store, err := openSealedStore(directory, make([]byte, stateKeySize))
	if err != nil {
		t.Fatal(err)
	}
	server := &tsnet.Server{
		Dir: directory, Store: store, Hostname: name, ControlURL: control.HTTPTestServer.URL,
		Logf: logger.Discard, UserLogf: logger.Discard,
	}
	t.Cleanup(func() { _ = server.Close() })
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	if _, err := server.Up(ctx); err != nil {
		t.Fatalf("the node %s: %v", name, err)
	}
	return server
}

// returning is a phone's node behind its proxy, with the safety net.
type returning struct {
	*wayBack
	control *testcontrol.Server
	states  chan *tailnetv1.NodeState
	offline atomic.Bool
}

func startReturning(t *testing.T, patience time.Duration) *returning {
	t.Helper()
	builtForUse(t)
	r := &returning{states: make(chan *tailnetv1.NodeState, 100)}
	quiet := slog.New(slog.DiscardHandler)
	nodes := NewNodes(func(state *tailnetv1.NodeState) { r.states <- state }, quiet)
	r.control = startTailnet(t)
	nodes.nodes["example"] = &node{
		tailnet: "example", domains: []string{returnDomain}, cancel: func() {},
		server: startTailnetNode(t, r.control, "phone"),
	}
	proxy, err := StartProxy(ownWay{nodes}, quiet)
	if err != nil {
		t.Fatal(err)
	}
	r.wayBack = &wayBack{
		nodes: nodes, proxy: &phoneProxy{proxy: proxy}, logger: quiet, patience: patience,
		nodeStays: new(sync.Mutex),
		online:    func() bool { return !r.offline.Load() },
	}
	t.Cleanup(func() { r.close(); r.proxy.close(); nodes.Close() })
	return r
}

// next gives the next state the app hears of, or nil when none comes in time.
func (r *returning) next(within time.Duration) *tailnetv1.NodeState {
	// What is already here counts even with no time to wait: select alone takes either at random.
	select {
	case state := <-r.states:
		return state
	default:
	}
	select {
	case state := <-r.states:
		return state
	case <-time.After(within):
		return nil
	}
}

func TestAWayThatHoldsIsReportedWithoutANewNode(t *testing.T) {
	r := startReturning(t, 20*time.Second)
	before := r.nodes.serverOf("example")
	r.returned(returnHost)
	if state := r.next(20 * time.Second); len(state.GetRunning().GetAddresses()) == 0 {
		t.Fatalf("state = %v", state)
	}
	if r.nodes.serverOf("example") != before {
		t.Fatal("a node that works started anew")
	}
}

func TestANodeWithNoWayStartsAnewBehindTheSameProxy(t *testing.T) {
	r := startReturning(t, time.Second)
	before := r.nodes.serverOf("example")
	port, username, password := r.proxy.proxy.Port(), r.proxy.proxy.username, r.proxy.proxy.password
	_ = before.Close() // The node is there, and nothing gets through it.
	r.returned(returnHost)
	if state := r.next(20 * time.Second); state.GetStarting() == nil {
		t.Fatalf("first state = %v", state)
	}
	r.running.Wait()
	var last *tailnetv1.NodeState
	for state := r.next(0); state != nil; state = r.next(0) {
		if state.GetNeedsLogin() != nil {
			t.Fatal("the new node asks for a sign-in")
		}
		last = state
	}
	if last.GetRunning() == nil {
		t.Fatalf("last state = %v", last)
	}
	if r.nodes.serverOf("example") == before || len(r.control.AllNodes()) != 2 {
		t.Fatalf("not the same node anew: the tailnet has %d", len(r.control.AllNodes()))
	}
	if !answersWithPassword(t, port, username, password) {
		t.Fatal("the proxy did not stay")
	}
}

func TestANodeStartsAnewOnceForAReturn(t *testing.T) {
	r := startReturning(t, time.Second)
	before := r.nodes.serverOf("example")
	r.returned(returnDownHost)
	if state := r.next(20 * time.Second); state.GetStarting() == nil {
		t.Fatalf("state = %v", state)
	}
	anew := r.nodes.serverOf("example")
	time.Sleep(3 * time.Second)
	if anew == before || r.nodes.serverOf("example") != anew {
		t.Fatal("not one new node")
	}
	r.left()
	r.running.Wait() // Leaving ends the search at once.
}

// While the app registers the node, a new start would take the registration from under it.
func TestANodeThatIsBeingRegisteredDoesNotStartAnew(t *testing.T) {
	r := startReturning(t, time.Second)
	before := r.nodes.serverOf("example")
	r.nodeStays.Lock()
	r.returned(returnDownHost)
	r.running.Wait()
	r.nodeStays.Unlock()
	if state := r.next(0); state != nil || r.nodes.serverOf("example") != before {
		t.Fatalf("the node started anew: %v", state)
	}
	r.returned(returnDownHost)
	if state := r.next(20 * time.Second); state.GetStarting() == nil {
		t.Fatalf("after the registration: %v", state)
	}
}

// The person starts over: the node's state goes, so that the next start makes a new one.
func TestANodeThatStartsOverLeavesNothing(t *testing.T) {
	r := startReturning(t, time.Second)
	folder := r.nodes.serverOf("example").Dir
	if err := r.nodes.forget(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(folder); !errors.Is(err, os.ErrNotExist) || r.nodes.serverOf("example") != nil {
		t.Fatalf("the old node stays (%v)", err)
	}
}

func TestAPhoneWithoutANetworkKeepsItsNode(t *testing.T) {
	r := startReturning(t, time.Second)
	r.offline.Store(true)
	r.returned(returnHost)
	if state := r.next(3 * time.Second); state != nil {
		t.Fatalf("state = %v", state)
	}
	r.offline.Store(false)
	if state := r.next(20 * time.Second); state.GetRunning() == nil {
		t.Fatalf("state = %v", state)
	}
}

// The library's own attempt has to be one the proxy takes for the page's.
func TestTheAttemptIsOneForTheProxy(t *testing.T) {
	p := startPhoneProxy(t)
	err := p.tunnel(t.Context(), returnHost)
	if err == nil || err.Error() != "403 "+http.StatusText(http.StatusForbidden) {
		t.Fatalf("a name of no tailnet gave %v", err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	silent, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = silent.Close() }()
	_ = p.proxy.listener.Close()
	p.proxy.listener = silent
	if err := p.tunnel(ctx, returnHost); err == nil || ctx.Err() == nil {
		t.Fatalf("a proxy that says nothing gave %v", err)
	}
}
