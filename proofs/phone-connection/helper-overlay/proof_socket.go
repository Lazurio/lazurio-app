// On Android the helper is a process of its own, so the trial's commands reach it over a socket in
// the app's private folder: one line in, one line of JSON back.

package main

import (
	"bufio"
	"log/slog"
	"net"
	"os"
	"path/filepath"
)

// serveProofControl takes the proxy over and serves the trial's commands. build-android-helper.sh
// calls it from a copy of the helper's main.go.
func serveProofControl(proxy *Proxy, nodes *Nodes, logger *slog.Logger) {
	path := os.Getenv("LAZURIO_PROOF_CONTROL")
	if path == "" {
		return
	}
	go watchStandstill(filepath.Join(filepath.Dir(path), "standstill-helper.txt"))
	taken, err := takeProxy(proxy, nodes, logger)
	if err != nil {
		logger.Error("the trial cannot take the proxy over", "error", err)
		return
	}
	_ = os.Remove(path)
	listener, err := net.Listen("unix", path)
	if err != nil {
		logger.Error("the trial's control socket", "error", err)
		return
	}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			line, _ := bufio.NewReader(conn).ReadString('\n')
			_, _ = conn.Write([]byte(taken.control(line) + "\n"))
			_ = conn.Close()
		}
	}()
}
