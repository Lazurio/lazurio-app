//go:build lazurio_mobile

package main

import (
	"fmt"
	"io"
	"log/slog"
	"net/http/httptest"
	"testing"
	"time"

	"google.golang.org/protobuf/encoding/protodelim"
	"tailscale.com/ipn/store/mem"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration/testcontrol"

	helperv1 "github.com/Lazurio/lazurio-app/helpers/tailnet/gen/lazurio/app/helper/v1"
	tailnetv1 "github.com/Lazurio/lazurio-app/helpers/tailnet/gen/lazurio/app/tailnet/v1"
)

// The phone drops its node and starts it again: the same conversation, port and password.
func TestADroppedNodeStartsAgainBehindTheSameProxy(t *testing.T) {
	builtForUse(t)
	control := &testcontrol.Server{RequireAuth: true, Logf: t.Logf}
	control.HTTPTestServer = httptest.NewUnstartedServer(control)
	control.HTTPTestServer.StartTLS()
	defer control.HTTPTestServer.Close()

	l := startLibrary(t)
	l.tell(t, fmt.Sprintf(`{"networks":[],"directory":%q}`, t.TempDir())+"\n")
	_ = l.next(t) // Hello
	endpoint := l.next(t).GetProxyEndpoint()
	start := &helperv1.AppMessage{RequestId: 1, Kind: &helperv1.AppMessage_StartNode{StartNode: &tailnetv1.StartNode{
		Tailnet: "example", ControlUrl: control.HTTPTestServer.URL, Hostname: "phone",
		StateDirectory: t.TempDir(), Domains: []string{"example.lazurio.io"}, StateKey: make([]byte, stateKeySize),
	}}}
	begin := func() {
		t.Helper()
		if _, err := protodelim.MarshalTo(l.toLibrary, start); err != nil {
			t.Fatal(err)
		}
		if answer := l.next(t); answer.GetRequestId() != 1 || answer.GetNodeState().GetStarting() == nil {
			t.Fatalf("answer = %v", answer)
		}
	}
	begin()
	l.tell(t, `{"dropNodes":true}`+"\n")
	for stopped := false; !stopped; {
		state := l.next(t).GetNodeState()
		stopped = state.GetStopped().GetReason() == droppedReason
	}
	begin()
	if !answersWithPassword(t, endpoint.GetPort(), endpoint.GetUsername(), endpoint.GetPassword()) {
		t.Fatal("the proxy did not stay")
	}
	go func() { _, _ = io.Copy(io.Discard, l.messages) }()
}

// A node that cannot stop holds up neither the phone nor its next node.
func TestAStuckNodeIsLeftBehind(t *testing.T) {
	reported := make(chan *tailnetv1.NodeState, 1)
	nodes := NewNodes(func(state *tailnetv1.NodeState) { reported <- state }, slog.New(slog.DiscardHandler))
	nodes.nodes["example"] = &node{
		tailnet: "example",
		cancel:  func() {},
		// Close waits for a start that never ends.
		server: &tsnet.Server{Dir: t.TempDir(), Store: new(mem.Store), ControlURL: "https://192.0.2.1"},
	}
	began := time.Now()
	nodes.drop(0)
	if took := time.Since(began); took > time.Second {
		t.Fatalf("dropping took %s", took)
	}
	if state := <-reported; state.GetTailnet() != "example" || state.GetStopped().GetReason() != droppedReason {
		t.Fatalf("state = %v", state)
	}
	if len(nodes.nodes) != 0 {
		t.Fatal("the node is still there")
	}
}
