//go:build lazurio_mobile

package main

import (
	"context"
	"errors"
	"net"
	"time"
)

// ownWay leads the proxy to an Environment through the node of its tailnet and in no other way.
//
// tsnet's own Dial gives an address that is no peer of the node to the device's system. A node an
// Admin has not approved yet has no peers, so with another VPN on the device in the same tailnet
// the pages came through that VPN: the app looked approved, and lost everything once the VPN was
// switched. The device's other networks are never the app's way to an Environment.
type ownWay struct{ nodes *Nodes }

// peerAgainAfter is how often a dial looks whether the Environment is among the peers by now, so a
// page that waits for the Admin's approval opens within the same attempt.
const peerAgainAfter = time.Second

var errNoPeer = errors.New("the node knows no such peer in its tailnet")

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
				target, _, err := dialer.UserDialPlan(ctx, network, address)
				if err == nil && dialer.UseNetstackForIP(target.Addr()) {
					return dialer.NetstackDialTCP(ctx, target)
				}
			}
			select {
			case <-ctx.Done():
				return nil, errors.Join(errNoPeer, ctx.Err())
			case <-time.After(peerAgainAfter):
			}
		}
	}, true
}
