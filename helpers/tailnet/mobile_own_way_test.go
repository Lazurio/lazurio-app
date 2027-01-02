//go:build lazurio_mobile

package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"tailscale.com/net/dns"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/types/dnstype"
	"tailscale.com/util/dnsname"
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

	dial, ok := ownWay{nodes: r.nodes, waits: nobodyWaits}.DialerFor(host)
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
	dial, _ := ownWay{nodes: r.nodes, waits: nobodyWaits}.DialerFor(host)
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
	r.control.AddDNSRecords(tailcfg.DNSRecord{Name: host, Value: environmentOf(t, r).String()})
	if err := <-opened; err != nil {
		t.Fatal(err)
	}
}

func TestANameOfNoTailnetHasNoWay(t *testing.T) {
	if _, ok := (ownWay{nodes: &Nodes{nodes: map[string]*node{}}, waits: nobodyWaits}).DialerFor("chat.example.org"); ok {
		t.Fatal("a name of no tailnet got a way")
	}
}

// A real tailnet does not list the Environments' names. It leads their domain to a resolver that is
// a node itself, and tsnet refuses that configuration on an iPhone (tailnetNames).
func TestAnEnvironmentIsFoundThroughTheTailnetsResolver(t *testing.T) {
	r := startReturning(t, time.Second)
	const domain, host = "organization.example", "chat.organization.example"
	r.nodes.nodes["example"].domains = []string{domain}
	names := startTailnetNode(t, r.control, "names")
	environment := environmentOf(t, r)
	packets, err := names.ListenPacket("udp", net.JoinHostPort(addressOf(names).String(), "53"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = packets.Close() }()
	go answerNames(packets, host, environment)
	r.control.SetDNSConfig(&tailcfg.DNSConfig{Proxied: true, Routes: map[string][]*dnstype.Resolver{
		domain: {{Addr: addressOf(names).String()}},
	}})

	// What an iPhone's library is left with: no routes and only the device's system to ask.
	phone := r.nodes.nodes["example"].server
	forgetRoutes(t, phone)

	dial, _ := ownWay{nodes: r.nodes, waits: nobodyWaits}.DialerFor(host)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	conn, err := dial(ctx, "tcp", net.JoinHostPort(host, "443"))
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.Close()

	other, stop := context.WithTimeout(t.Context(), 3*time.Second)
	defer stop()
	if _, err := dial(other, "tcp", "nobody."+domain+":443"); !errors.Is(err, errNoPeer) {
		t.Fatalf("a name the resolver does not know: %v", err)
	}
}

func TestTheLongestSuffixGivesTheResolvers(t *testing.T) {
	near, far := []*dnstype.Resolver{{Addr: "100.64.0.1"}}, []*dnstype.Resolver{{Addr: "100.64.0.2"}}
	routes := map[string][]*dnstype.Resolver{"example.org.": far, "a.example.org": near}
	for host, want := range map[string][]*dnstype.Resolver{
		"chat.a.example.org": near, "A.Example.org.": near, "b.example.org": far,
		"notexample.org": nil, "org": nil,
	} {
		if got := resolversOf(routes, host); len(got) != len(want) || len(got) > 0 && got[0] != want[0] {
			t.Errorf("%s: %v", host, got)
		}
	}
}

func addressOf(server *tsnet.Server) netip.Addr {
	four, _ := server.TailscaleIPs()
	return four
}

func environmentOf(t *testing.T, r *returning) netip.Addr {
	t.Helper()
	for _, node := range r.control.AllNodes() {
		if node.Hostinfo.Hostname() == "environment" {
			return node.Addresses[0].Addr()
		}
	}
	t.Fatal("no Environment")
	return netip.Addr{}
}

// forgetRoutes waits until the node has its routes and takes them out of its resolver.
func forgetRoutes(t *testing.T, server *tsnet.Server) {
	t.Helper()
	const probe = dnsname.FQDN("chat.organization.example.")
	manager := server.Sys().DNSManager.Get()
	for deadline := time.Now().Add(10 * time.Second); !manager.Resolver().HasConfiguredRouteFor(probe); {
		if time.Now().After(deadline) {
			t.Fatal("the node never got its routes")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err := manager.Set(dns.Config{}); err != nil {
		t.Fatal(err)
	}
}

func answerNames(packets net.PacketConn, host string, address netip.Addr) {
	buffer := make([]byte, 1500)
	for {
		size, from, err := packets.ReadFrom(buffer)
		if err != nil {
			return
		}
		var message dnsmessage.Message
		if message.Unpack(buffer[:size]) != nil || len(message.Questions) != 1 {
			continue
		}
		asked := message.Questions[0]
		message.Response, message.Additionals = true, nil
		switch {
		case asked.Name.String() != host+".":
			message.RCode = dnsmessage.RCodeNameError
		case asked.Type == dnsmessage.TypeA:
			message.Answers = []dnsmessage.Resource{{
				Header: dnsmessage.ResourceHeader{Name: asked.Name, Class: dnsmessage.ClassINET, TTL: 1},
				Body:   &dnsmessage.AResource{A: address.As4()},
			}}
		}
		if answer, err := message.Pack(); err == nil {
			_, _ = packets.WriteTo(answer, from)
		}
	}
}

func nobodyWaits(string) bool { return false }
