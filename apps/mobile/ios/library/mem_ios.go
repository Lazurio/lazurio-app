// Copyright (c) Tailscale Inc & contributors
// SPDX-License-Identifier: BSD-3-Clause

// This is tailscale's wgengine/wgcfg/mem_ios.go with one number changed: 4096 packet buffers
// instead of 64. patch-tailscale.sh puts it in place of the original when the app's library is
// built, and refuses to when the original is not the file this one was made from.
//
// Why: the 64 buffers are meant for the memory limit of iOS network extensions. Lazurio App runs
// the node in the app itself, which has no such limit. After a sleep of about a quarter of an hour
// the packets that wait for a new WireGuard handshake held all 64, so the node could not read the
// answer to its own handshake, and in 9 of 22 trials the connection did not come back. With 4096,
// the library's own number for Android, it came back 9 times of 9.

package wgcfg

import (
	"github.com/tailscale/wireguard-go/device"
)

func getMemoryOptions() []device.Option {
	return []device.Option{
		device.WithQueueStagedSize(64),
		device.WithQueueOutboundSize(64),
		device.WithQueueInboundSize(64),
		device.WithQueueHandshakeSize(64),
		device.WithPreallocatedBuffersPerPool(4096),
	}
}
