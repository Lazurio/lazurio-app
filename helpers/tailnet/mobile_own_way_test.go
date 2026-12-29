//go:build lazurio_mobile

package main

import (
	"context"
	"errors"
	"net"
	"testing"
	"time"

	"tailscale.com/tailcfg"
)

// A name of the tailnet whose address is no peer of the node, but answers on the device's own
// network: what an Environment is to a node without the Admin's approval beside another VPN.
func TestAnEnvironmentIsNeverReachedOverTheDevicesOwnNetwork(t *testing.T) {
	r := startReturning(t, time.Second)
	const host = "elsewhere." + returnDomain
	other, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = other.Close() }()
	_, port, _ := net.SplitHostPort(other.Addr().String())
	r.control.AddDNSRecords(tailcfg.DNSRecord{Name: host, Value: "127.0.0.1"})

	// tsnet's own dial goes there: without this the test would prove nothing.
	leaks, _ := r.nodes.DialerFor(host)
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(100 * time.Millisecond) {
		conn, err := leaks(t.Context(), "tcp", net.JoinHostPort(host, port))
		if err == nil {
			_ = conn.Close()
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("tsnet does not reach the device's network: %v", err)
		}
	}

	dial, ok := ownWay{r.nodes}.DialerFor(host)
	if !ok {
		t.Fatal("the node does not serve the name")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	conn, err := dial(ctx, "tcp", net.JoinHostPort(host, port))
	if err == nil {
		_ = conn.Close()
		t.Fatal("the Environment was reached around the node")
	}
	if !errors.Is(err, errNoPeer) {
		t.Fatalf("error = %v", err)
	}
}

func TestAnAttemptThatWaitsOpensOnceTheEnvironmentIsKnown(t *testing.T) {
	r := startReturning(t, time.Second)
	const host = "approved." + returnDomain
	dial, _ := ownWay{r.nodes}.DialerFor(host)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	opened := make(chan error, 1)
	go func() {
		conn, err := dial(ctx, "tcp", net.JoinHostPort(host, "443"))
		if err == nil {
			_ = conn.Close()
		}
		opened <- err
	}()
	select {
	case err := <-opened:
		t.Fatalf("the attempt did not wait: %v", err)
	case <-time.After(1500 * time.Millisecond):
	}
	var environment string
	for _, node := range r.control.AllNodes() {
		if node.Hostinfo.Hostname() == "environment" {
			environment = node.Addresses[0].Addr().String()
		}
	}
	r.control.AddDNSRecords(tailcfg.DNSRecord{Name: host, Value: environment})
	if err := <-opened; err != nil {
		t.Fatal(err)
	}
}

func TestANameOfNoTailnetHasNoWay(t *testing.T) {
	if _, ok := (ownWay{&Nodes{nodes: map[string]*node{}}}).DialerFor("chat.example.org"); ok {
		t.Fatal("a name of no tailnet got a way")
	}
}
