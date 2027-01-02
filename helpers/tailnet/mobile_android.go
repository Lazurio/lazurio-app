//go:build lazurio_mobile

package main

/*
#include <jni.h>
*/
import "C"

import "tailscale.com/net/netmon"

func init() {
	setDefaultInterface = netmon.UpdateLastKnownDefaultRouteInterface
}

// The library's one entry on Android: io.lazurio.app.tailnet.TailnetLibrary.serve(in, out, phone,
// said). It takes the four descriptors over and returns when the conversation ends, 0 after an orderly one.
//
//export Java_io_lazurio_app_tailnet_TailnetLibrary_serve
func Java_io_lazurio_app_tailnet_TailnetLibrary_serve( //nolint:revive // The name JNI looks for.
	env *C.JNIEnv, class C.jclass, in, out, phone, said C.jint,
) C.jint {
	_, _ = env, class
	return C.jint(runLibraryOn(int(in), int(out), int(phone), int(said))) //nolint:gosec // 0 or 1.
}
