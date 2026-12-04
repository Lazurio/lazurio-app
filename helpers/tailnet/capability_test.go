package main

import (
	"testing"

	"tailscale.com/tailcfg"
)

// Capability version 152 (Tailscale 1.106) is "Client supports hybrid post-quantum handshakes".
// Headscale before 0.29.8 sends each peer the receiving node's capability version, so a client at
// 152 or later cannot connect to older peers (juanfont/headscale#3724, fixed in Headscale v0.29.8:
// https://github.com/juanfont/headscale/releases/tag/v0.29.8). Lazurio's networks run an older
// Headscale today. Remove this test, and only then raise tailscale.com, once every network runs
// Headscale 0.29.8 or later (Lazurio/lazurio-app#216).
func TestCapabilityVersionStaysBelowHybridHandshakes(t *testing.T) {
	if tailcfg.CurrentCapabilityVersion >= 152 {
		t.Fatalf("tailscale.com raises the capability version to %d; keep it below 152 until every network runs Headscale 0.29.8 (Lazurio/lazurio-app#216)", tailcfg.CurrentCapabilityVersion)
	}
}
