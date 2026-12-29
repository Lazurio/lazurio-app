//go:build lazurio_mobile

package main

/*
#include <stdint.h>
*/
import "C"

import (
	"reflect"

	"github.com/tailscale/wireguard-go/conn"
	"github.com/tailscale/wireguard-go/device"
	"github.com/tailscale/wireguard-go/tun/tuntest"
	"tailscale.com/net/netmon"
	"tailscale.com/wgengine/wgcfg"
)

func init() {
	setDefaultInterface = netmon.UpdateLastKnownDefaultRouteInterface
}

// The library's entry on an iPhone and an iPad (App/LazurioApp-Bridging-Header.h). It takes the
// four descriptors over and returns when the conversation ends, 0 after an orderly one.
//
//export LazurioTailnetServe
func LazurioTailnetServe(in, out, phone, said C.int) C.int {
	return C.int(runLibraryOn(int(in), int(out), int(phone), int(said))) //nolint:gosec // 0 or 1.
}

// How many packets this library may hold at once, asked of a device made the way the node makes
// its own. The app's test and the trial's result show by it that the library was built with
// apps/mobile/ios/library/mem_ios.go and not with tailscale's limit of 64.
//
//export LazurioTailnetPacketBuffers
func LazurioTailnetPacketBuffers() C.int {
	made := wgcfg.NewDevice(
		tuntest.NewChannelTUN().TUN(), conn.NewDefaultBind(), device.NewLogger(device.LogLevelSilent, ""))
	defer made.Close()
	limit := reflect.ValueOf(made).Elem().FieldByName("config").FieldByName("preallocatedBuffersPerPool")
	if !limit.IsValid() {
		return -1
	}
	return C.int(limit.Uint()) //nolint:gosec // The limit is a small number.
}
