//go:build lazurio_mobile && lazurio_testca

package main

import "os"

// Only the debuggable build for the emulator holds this file. The test network's certificate
// authority is installed there as a person's own, where Go does not look by itself.
func init() {
	_ = os.Setenv("SSL_CERT_DIR", "/system/etc/security/cacerts:/data/misc/user/0/cacerts-added")
}
