// The trial's commands on iOS, where the helper is linked into the app. It adds to the first
// proof's ios_export.go, which starts the node and the proxy.

package main

/*
#include <stdlib.h>
*/
import "C"

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"time"
)

var iosTaken *proofProxy

// proofLogger keeps the node's whole log beside the app's, so a node that stops working after a
// sleep can be looked at.
func proofLogger(stateDirectory string) *slog.Logger {
	folder := filepath.Join(stateDirectory, "..", "..", "..", "..", "Documents")
	file, err := os.OpenFile(filepath.Join(folder, "helper.log"), os.O_TRUNC|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return slog.New(slog.NewJSONHandler(os.Stderr, nil))
	}
	return slog.New(slog.NewTextHandler(file, &slog.HandlerOptions{Level: slog.LevelDebug}))
}

// LazurioProofTake takes over the proxy that LazurioTailnetStart began and returns an error or "".
//
//export LazurioProofTake
func LazurioProofTake(folder *C.char) *C.char {
	logger := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	taken, err := takeProxy(iosProxy, iosNodes, logger)
	if err != nil {
		return C.CString(err.Error())
	}
	iosTaken = taken
	go watchStandstill(filepath.Join(C.GoString(folder), "standstill-helper.txt"))
	return C.CString("")
}

//export LazurioProofControl
func LazurioProofControl(line *C.char) *C.char {
	return C.CString(iosTaken.control(C.GoString(line)))
}

// LazurioProofLoginURL gives the sign-in address of a node that waits for one, or "".
//
//export LazurioProofLoginURL
func LazurioProofLoginURL() *C.char {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	for _, server := range iosNodes.servers() {
		if client, err := server.LocalClient(); err == nil {
			if status, err := client.StatusWithoutPeers(ctx); err == nil && status.AuthURL != "" {
				return C.CString(status.AuthURL)
			}
		}
	}
	return C.CString("")
}
