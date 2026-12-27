//go:build lazurio_mobile && lazurio_testca

package main

/*
#include <stdlib.h>
*/
import "C"

import (
	"os"
	"unsafe"
)

// Only the debuggable build for the emulator holds this file. Go read this process's environment
// before the app could add to it, so the test tailnet's certificate authority, which the app names
// in SSL_CERT_FILE before it loads the library, is taken over from C here.
func init() {
	name := C.CString("SSL_CERT_FILE")
	defer C.free(unsafe.Pointer(name))
	if value := C.getenv(name); value != nil {
		_ = os.Setenv("SSL_CERT_FILE", C.GoString(value))
	}
}
