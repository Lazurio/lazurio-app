//go:build lazurio_mobile

package main

import "tailscale.com/envknob"

// lossRecoveryKnob is tailscale's own switch of RACK, the way its TCP finds lost packets.
const lossRecoveryKnob = "TS_NETSTACK_ENABLE_RACK"

// The TCP of a node sends the data of a page's upload. This version of tailscale turns RACK on, and
// the gVisor below it sends about two packets per timeout after a burst was lost
// (tailscale/tailscale#21946): of 3,179 transfers of 3 MB between two nodes on one computer 19 took
// from 2 to 91 seconds, and without RACK none of 4,447 took more than 0.4. Without it a node finds
// lost packets as in tailscale 1.82 to 1.102. That is slower on a path that reorders packets
// (tailscale/tailscale#20893). Take this away when go.mod has google/gvisor#15432 and #16081.
func init() {
	envknob.Setenv(lossRecoveryKnob, "false")
}
