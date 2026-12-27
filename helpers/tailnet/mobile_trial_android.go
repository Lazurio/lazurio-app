//go:build lazurio_mobile && lazurio_trial

package main

/*
#include <jni.h>
*/
import "C"

import "os"

// The trial's two calls from io.lazurio.app.trial.TrialLibrary: observe gives the descriptor that
// gets the measurement's lines, mark notes a moment to measure from.

//export Java_io_lazurio_app_trial_TrialLibrary_observe
func Java_io_lazurio_app_trial_TrialLibrary_observe( //nolint:revive // The name JNI looks for.
	env *C.JNIEnv, class C.jclass, out C.jint,
) {
	_, _ = env, class
	trial.observe(os.NewFile(uintptr(out), "trial"))
}

//export Java_io_lazurio_app_trial_TrialLibrary_mark
func Java_io_lazurio_app_trial_TrialLibrary_mark( //nolint:revive // The name JNI looks for.
	env *C.JNIEnv, class C.jclass, id C.jlong,
) {
	_, _ = env, class
	trial.mark(int64(id))
}
