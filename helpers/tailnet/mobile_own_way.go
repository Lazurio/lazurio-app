//go:build lazurio_mobile

package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"strings"
	"time"

	"tailscale.com/net/tsdial"
	"tailscale.com/tsnet"
	"tailscale.com/types/dnstype"
)

// ownWay leads the proxy to an Environment through the node of its tailnet and in no other way.
//
// tsnet's own Dial gives an address that is no peer of the node to the device's system. A node an
// Admin has not approved yet has no peers, so with another VPN on the device in the same tailnet
// the pages came through that VPN: the app looked approved, and lost everything once the VPN was
// switched. The device's other networks are never the app's way to an Environment.
type ownWay struct {
	nodes *Nodes
	// waits tells whether a network's node gets in only once the person does something: then nobody waits
	// for it, and the page makes room for the app's own screen at once.
	waits func(tailnet string) bool
}

// peerAgainAfter is how often a dial looks whether the Environment is among the peers by now, so a
// page that waits for the Admin's approval opens within the same attempt.
const peerAgainAfter = time.Second

var errNoPeer = errors.New("the node knows no such peer in its tailnet")

var errNoName = errors.New("the node's tailnet has nobody to ask for this name")

func (o ownWay) DialerFor(hostname string) (DialFunc, bool) {
	candidate := o.nodes.nodeOf(hostname)
	if candidate == nil {
		return nil, false
	}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		dialer := candidate.server.Sys().Dialer.Get()
		for {
			// Before the node has its map it has no address and knows no name.
			if four, six := candidate.server.TailscaleIPs(); four.IsValid() || six.IsValid() {
				dialer.SetUserDialResolver(tailnetNames{candidate.server, dialer}.resolve)
				target, _, err := dialer.UserDialPlan(ctx, network, address)
				if err == nil && dialer.UseNetstackForIP(target.Addr()) {
					return dialer.NetstackDialTCP(ctx, target)
				}
			}
			if o.waits(candidate.tailnet) {
				return nil, errNoPeer
			}
			select {
			case <-ctx.Done():
				return nil, errors.Join(errNoPeer, ctx.Err())
			case <-time.After(peerAgainAfter):
			}
		}
	}, true
}

// tailnetNames asks for the names the control server leads to a resolver inside the tailnet, which
// all the Environments' names are.
//
// tsnet would do it, but not on an iPhone and an iPad. There its library expects the system's VPN
// around it and refuses the tailnet's whole DNS configuration without one ("getting OS base config
// is not supported"). It then asked the device's system instead, which knows an Environment only
// while another VPN joins the device to the same tailnet. Android goes the same way, so that both
// have one.
type tailnetNames struct {
	server *tsnet.Server
	dialer *tsdial.Dialer
}

func (n tailnetNames) resolve(ctx context.Context, network, host string, port uint16) ([]netip.AddrPort, error) {
	client, err := n.server.LocalClient()
	if err != nil {
		return nil, err
	}
	config, err := client.DNSConfig(ctx)
	if err != nil {
		return nil, err
	}
	names := &net.Resolver{PreferGo: true, Dial: n.dialAny(resolversOf(config.Routes, host))}
	// The dot at the end keeps the device's own search domains out.
	found, err := names.LookupNetIP(ctx, "ip"+strings.TrimLeft(network, "tcpud"), host+".")
	if err != nil {
		return nil, err
	}
	addresses := make([]netip.AddrPort, 0, len(found))
	for _, address := range found {
		addresses = append(addresses, netip.AddrPortFrom(address.Unmap(), port))
	}
	return addresses, nil
}

// dialAny connects to the first of the resolvers the node has among its peers, whatever address
// Go's resolver read from the device.
func (n tailnetNames) dialAny(resolvers []*dnstype.Resolver) func(context.Context, string, string) (net.Conn, error) {
	return func(ctx context.Context, network, _ string) (net.Conn, error) {
		for _, resolver := range resolvers {
			address, ok := resolver.IPPort()
			if !ok || !n.dialer.UseNetstackForIP(address.Addr()) {
				continue
			}
			if strings.HasPrefix(network, "udp") {
				return n.dialer.NetstackDialUDP(ctx, address)
			}
			return n.dialer.NetstackDialTCP(ctx, address)
		}
		return nil, errNoName
	}
}

// resolversOf gives the resolvers of the longest suffix that covers the host.
func resolversOf(routes map[string][]*dnstype.Resolver, host string) []*dnstype.Resolver {
	host = normalizeDomain(host)
	var longest string
	var found []*dnstype.Resolver
	for suffix, resolvers := range routes {
		suffix = normalizeDomain(suffix)
		if (host == suffix || strings.HasSuffix(host, "."+suffix)) && len(suffix) > len(longest) {
			longest, found = suffix, resolvers
		}
	}
	return found
}
