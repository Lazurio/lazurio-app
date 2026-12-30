//go:build lazurio_mobile && lazurio_trial

package main

// TO REMOVE, the whole file, once Lazurio Auth has the switch on: until then the trial, and no other
// build, takes a missing switch as allowed (docs/adr/0011, point 3). The tag lazurio_trial is only in
// the trial's builds, so the real app cannot hold this.
func init() { missingAllowed = true }
