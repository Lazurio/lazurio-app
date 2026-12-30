package main

import (
	"bytes"
	"context"
	"log/slog"
	"net"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tailscale.com/net/netns"
	"tailscale.com/tailcfg"
	"tailscale.com/tailcfg/nodecap"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/logger"

	tailnetv1 "github.com/Lazurio/lazurio-app/helpers/tailnet/gen/lazurio/app/tailnet/v1"
)

// startSignInControl runs a control server that lets a node in only after a person's sign-in.
func startSignInControl(t *testing.T) *testcontrol.Server {
	t.Helper()
	netns.SetEnabled(false)
	t.Cleanup(func() { netns.SetEnabled(true) })
	control := &testcontrol.Server{
		DERPMap:        startTestDERP(t),
		DNSConfig:      &tailcfg.DNSConfig{Proxied: true},
		MagicDNSDomain: "tail-scale.ts.net",
		RequireAuth:    true,
		Logf:           logger.Discard,
	}
	control.HTTPTestServer = httptest.NewUnstartedServer(control)
	control.HTTPTestServer.Start()
	t.Cleanup(control.HTTPTestServer.Close)
	return control
}

// signInNode is a node of the helper's own kind and what it reported.
type signInNode struct {
	nodes  *Nodes
	first  *tailnetv1.NodeState
	states chan *tailnetv1.NodeState
	log    *lockedBuffer
}

func startSignInNode(t *testing.T, control *testcontrol.Server, directory string) *signInNode {
	t.Helper()
	log := &lockedBuffer{}
	states := make(chan *tailnetv1.NodeState, 64)
	started := &signInNode{
		nodes:  NewNodes(func(state *tailnetv1.NodeState) { states <- state }, slog.New(slog.NewJSONHandler(log, &slog.HandlerOptions{Level: slog.LevelDebug}))),
		states: states,
		log:    log,
	}
	t.Cleanup(started.nodes.Close)
	request := validRequest()
	// The test's control server speaks plain HTTP on the loopback, which Start refuses.
	request.ControlUrl, request.StateDirectory = control.HTTPTestServer.URL, directory
	started.nodes.mu.Lock()
	first, begin, err := started.nodes.start(request, request.GetDomains())
	started.nodes.mu.Unlock()
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	started.first = first
	begin()
	return started
}

// until gives the first state that fits.
func (n *signInNode) until(t *testing.T, what string, fits func(*tailnetv1.NodeState) bool) *tailnetv1.NodeState {
	t.Helper()
	deadline := time.After(20 * time.Second)
	for {
		select {
		case state := <-n.states:
			if fits(state) {
				return state
			}
		case <-deadline:
			t.Fatalf("the node never reported %s", what)
		}
	}
}

func withAddress(state *tailnetv1.NodeState) bool { return state.GetNeedsLogin().GetLoginUrl() != "" }
func withoutAddress(state *tailnetv1.NodeState) bool {
	return state.GetNeedsLogin() != nil && state.GetNeedsLogin().GetLoginUrl() == ""
}
func isRunning(state *tailnetv1.NodeState) bool { return state.GetRunning() != nil }

func (n *signInNode) requestLogin(t *testing.T) error {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return n.nodes.RequestLogin(ctx, "example")
}

func TestANodeWithoutStateSaysSoAndOneThatRanSaysWhoItIs(t *testing.T) {
	control := startSignInControl(t)
	directory := filepath.Join(t.TempDir(), "example")
	node := startSignInNode(t, control, directory)
	if !node.first.GetStarting().GetHadNoState() {
		t.Error("a new node does not say that it had no state")
	}
	address := node.until(t, "an address", withAddress).GetNeedsLogin().GetLoginUrl()

	// Asked again before the sign-in, the node reports its address once more, without a new start.
	if err := node.requestLogin(t); err != nil {
		t.Fatalf("request a sign-in: %v", err)
	}
	newest := node.until(t, "the address again", withAddress).GetNeedsLogin().GetLoginUrl()
	if !control.CompleteAuth(newest) {
		t.Fatal("the control server does not know the newest address")
	}
	running := node.until(t, "that it runs", isRunning).GetRunning()
	if running.GetName() != "alice-macbook-app" {
		t.Errorf("name = %q", running.GetName())
	}
	known := control.AllNodes()
	if len(known) != 1 || running.GetNodeKey() != known[0].Key.String() {
		t.Errorf("the node key is not the one the control server holds")
	}
	if len(running.GetAddresses()) == 0 {
		t.Error("no address in the tailnet")
	}
	// A node that runs is never asked to sign in again.
	if err := node.requestLogin(t); err == nil {
		t.Error("a running node took a request for a sign-in")
	}
	for _, secret := range []string{address, newest, strings.TrimPrefix(newest, control.HTTPTestServer.URL)} {
		if bytes.Contains([]byte(node.log.String()), []byte(secret)) {
			t.Error("the log carries the sign-in's address")
		}
	}
	node.nodes.Close()

	again := startSignInNode(t, control, directory)
	if again.first.GetStarting().GetHadNoState() {
		t.Error("a node with a state says that it had none")
	}
	again.until(t, "that it runs again", isRunning)
}

func TestANodeThatLostItsRegistrationWaitsWithoutAnAddressUntilAsked(t *testing.T) {
	control := startSignInControl(t)
	node := startSignInNode(t, control, filepath.Join(t.TempDir(), "example"))
	first := node.until(t, "an address", withAddress).GetNeedsLogin().GetLoginUrl()
	if !control.CompleteAuth(first) {
		t.Fatal("the control server does not know the address")
	}
	before := node.until(t, "that it runs", isRunning).GetRunning().GetNodeKey()

	// The network's operator ends the node's registration while the app runs.
	expired := control.AllNodes()[0]
	expired.KeyExpiry = time.Now().Add(-time.Minute)
	control.UpdateNode(expired)
	node.until(t, "that it waits without an address", withoutAddress)
	if err := node.requestLogin(t); err != nil {
		t.Fatalf("request a sign-in: %v", err)
	}
	second := node.until(t, "a new address", withAddress).GetNeedsLogin().GetLoginUrl()
	if second == first {
		t.Fatal("the old address came again")
	}
	// The test's control server copies the ended time to the new key. The old registration stays ended:
	// let in again, the node would first run with its old key.
	for _, known := range control.AllNodes() {
		if known.Key == expired.Key {
			continue
		}
		known.KeyExpiry = time.Time{}
		control.UpdateNode(known)
	}
	if !control.CompleteAuth(second) {
		t.Fatal("the control server does not know the new address")
	}
	// The code an Admin compares is made from the current key.
	if after := node.until(t, "that it runs again", isRunning).GetRunning().GetNodeKey(); after == before || after == "" {
		t.Errorf("the node key after a new sign-in is %q, before it was %q", after, before)
	}
}

// A node starts from the network map it kept on disk. That map says nothing of what the operator did
// while the app was closed: a node the operator removed waits for a sign-in, though it has a map.
func TestANodeRemovedWhileClosedWaitsThoughItKeptItsMap(t *testing.T) {
	control := startSignInControl(t)
	directory := filepath.Join(t.TempDir(), "example")
	node := startSignInNode(t, control, directory)
	if !control.CompleteAuth(node.until(t, "an address", withAddress).GetNeedsLogin().GetLoginUrl()) {
		t.Fatal("the control server does not know the address")
	}
	node.until(t, "that it runs", isRunning)
	control.SetNodeCapMap(control.AllNodes()[0].Key, tailcfg.NodeCapMap{nodecap.CacheNetworkMaps: nil})
	kept := filepath.Join(directory, "profile-data", "*", "netmap-cache", "*")
	for deadline := time.Now().Add(20 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if files, _ := filepath.Glob(kept); len(files) > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the node kept no map")
		}
	}
	node.nodes.Close()

	// The same control server, which no longer knows the node.
	removed := &testcontrol.Server{
		DERPMap:        control.DERPMap,
		DNSConfig:      control.DNSConfig,
		MagicDNSDomain: control.MagicDNSDomain,
		RequireAuth:    true,
		Logf:           logger.Discard,
	}
	removed.HTTPTestServer = httptest.NewUnstartedServer(removed)
	if err := removed.HTTPTestServer.Listener.Close(); err != nil {
		t.Fatal(err)
	}
	address := control.HTTPTestServer.Listener.Addr().String()
	control.HTTPTestServer.Close()
	listener, err := net.Listen("tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	removed.HTTPTestServer.Listener = listener
	removed.HTTPTestServer.Start()
	t.Cleanup(removed.HTTPTestServer.Close)

	again := startSignInNode(t, removed, directory)
	if again.first.GetStarting().GetHadNoState() {
		t.Error("a removed node says that it had no state")
	}
	waiting := again.until(t, "that it waits for a sign-in", withAddress)
	if err := again.requestLogin(t); err != nil {
		t.Fatalf("request a sign-in: %v", err)
	}
	newest := again.until(t, "the address again", withAddress)
	if waiting.GetNeedsLogin().GetLoginUrl() == "" || !removed.CompleteAuth(newest.GetNeedsLogin().GetLoginUrl()) {
		t.Fatal("the control server does not know the newest address")
	}
	again.until(t, "that it runs again", isRunning)
}

func TestRequestLoginRefusesANodeThatDoesNotRun(t *testing.T) {
	nodes := NewNodes(func(*tailnetv1.NodeState) {}, slog.Default())
	if err := nodes.RequestLogin(context.Background(), "example"); err == nil {
		t.Fatal("a node that never started took a request")
	}
}
