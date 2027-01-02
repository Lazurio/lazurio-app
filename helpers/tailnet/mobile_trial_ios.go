//go:build lazurio_mobile && lazurio_trial

package main

/*
#include <stdint.h>
*/
import "C"

import "os"

// The trial's two calls on an iPhone: observe gives the descriptor that gets the measurement's
// lines, mark notes a moment to measure from.

//export LazurioTrialObserve
func LazurioTrialObserve(out C.int) {
	trial.observe(os.NewFile(uintptr(out), "trial"))
}

//export LazurioTrialMark
func LazurioTrialMark(id C.int64_t) {
	trial.mark(int64(id))
}
