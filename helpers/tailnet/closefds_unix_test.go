//go:build unix

package main

import (
	"bufio"
	"io"
	"net"
	"os"
	"os/exec"
	"strings"
	"testing"
)

const inheritedFDTestEnv = "LAZURIO_TAILNET_TEST_CLOSE_INHERITED_FDS"

func TestCloseInheritedFDsHelperProcess(t *testing.T) {
	if os.Getenv(inheritedFDTestEnv) != "1" {
		return
	}
	closeInheritedFDs()
	// Confirm Go's own netpoller (epoll/kqueue) still works after closing inherited descriptors.
	own, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("own listener after closeInheritedFDs: %v", err)
	}
	defer func() { _ = own.Close() }()
	if _, err := io.WriteString(os.Stdout, "ready\n"); err != nil {
		t.Fatalf("write ready: %v", err)
	}
	// Stay alive until the parent closes stdin, so the parent proves the port is free while this
	// child is still running.
	_, _ = io.ReadAll(os.Stdin)
}

func TestCloseInheritedFDsDropsListeningSocket(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	address := listener.Addr().String()
	tcpListener, ok := listener.(*net.TCPListener)
	if !ok {
		_ = listener.Close()
		t.Fatal("expected *net.TCPListener")
	}
	file, err := tcpListener.File()
	if err != nil {
		_ = listener.Close()
		t.Fatalf("listener.File: %v", err)
	}

	exe, err := os.Executable()
	if err != nil {
		_ = file.Close()
		_ = listener.Close()
		t.Fatalf("os.Executable: %v", err)
	}
	cmd := exec.Command(exe, "-test.run=^TestCloseInheritedFDsHelperProcess$") //nolint:gosec // Re-execs the current test binary.
	cmd.Env = append(os.Environ(), inheritedFDTestEnv+"=1")
	// ExtraFiles passes the listening socket to the child at fd 3 without FD_CLOEXEC.
	cmd.ExtraFiles = []*os.File{file}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		_ = file.Close()
		_ = listener.Close()
		t.Fatalf("StdinPipe: %v", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = file.Close()
		_ = listener.Close()
		t.Fatalf("StdoutPipe: %v", err)
	}
	if err := cmd.Start(); err != nil {
		_ = file.Close()
		_ = listener.Close()
		t.Fatalf("cmd.Start: %v", err)
	}
	defer func() {
		_ = stdin.Close()
		_ = cmd.Wait()
	}()

	// Close the parent's copies of the listening socket right away. If the child still held its
	// inherited copy, re-binding address below would fail with EADDRINUSE.
	_ = file.Close()
	_ = listener.Close()

	reader := bufio.NewReader(stdout)
	line, err := reader.ReadString('\n')
	if err != nil {
		t.Fatalf("wait for child ready: %v", err)
	}
	if strings.TrimSpace(line) != "ready" {
		t.Fatalf("unexpected child line: %q", line)
	}

	rebound, err := net.Listen("tcp", address)
	if err != nil {
		t.Fatalf("port %s is still held while child is alive: %v", address, err)
	}
	_ = rebound.Close()

	if err := stdin.Close(); err != nil {
		t.Fatalf("close stdin: %v", err)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatalf("child exited with error: %v", err)
	}
}
