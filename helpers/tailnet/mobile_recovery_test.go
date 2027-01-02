//go:build lazurio_mobile

package main

import (
	"reflect"
	"testing"
	"unsafe"

	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
	"gvisor.dev/gvisor/pkg/tcpip/transport/tcp"
)

// The switch is a name in the environment, which a newer tailscale may drop without a word. So this
// asks the TCP of a running node, which tailscale keeps to itself.
func TestANodeFindsLostPacketsWithoutRACK(t *testing.T) {
	builtForUse(t)
	node := startTailnetNode(t, startTailnet(t), "phone")
	field := reflect.ValueOf(node.Sys().Netstack.Get()).Elem().FieldByName("ipstack")
	if !field.IsValid() || field.Type() != reflect.TypeFor[*stack.Stack]() {
		t.Fatal("tailscale keeps the node's TCP elsewhere; find it and change this test")
	}
	network := *(**stack.Stack)(unsafe.Pointer(field.UnsafeAddr())) //nolint:gosec // The only way to a field tailscale keeps private.
	var recovery tcpip.TCPRecovery
	if err := network.TransportProtocolOption(tcp.ProtocolNumber, &recovery); err != nil {
		t.Fatal(err)
	}
	if recovery&tcpip.TCPRACKLossDetection != 0 {
		t.Fatalf("the node uses RACK (%d)", recovery)
	}
}
