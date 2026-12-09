//go:build unix

package main

import (
	"bufio"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

const (
	inheritedFDTestEnv    = "LAZURIO_TAILNET_TEST_CLOSE_INHERITED_FDS"
	highFallbackTargetFD  = 65540
	minFallbackHeadroomFD = 16
)

func TestCloseInheritedFDsHelperProcess(t *testing.T) {
	mode := os.Getenv(inheritedFDTestEnv)
	switch mode {
	case "1":
		closeInheritedFDs()
	case "fallback":
		moveInheritedFDHigh(t, 3)
		closeInheritedFDsFrom(nil)
	default:
		return
	}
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

func moveInheritedFDHigh(t *testing.T, fd int) {
	t.Helper()
	target := highFallbackTargetFD
	var rlim unix.Rlimit
	if err := unix.Getrlimit(unix.RLIMIT_NOFILE, &rlim); err == nil && rlim.Cur != unix.RLIM_INFINITY {
		wanted := uint64(highFallbackTargetFD + minFallbackHeadroomFD)
		if rlim.Cur < wanted {
			if rlim.Max == unix.RLIM_INFINITY || rlim.Max >= wanted {
				raised := unix.Rlimit{Cur: wanted, Max: rlim.Max}
				if err := unix.Setrlimit(unix.RLIMIT_NOFILE, &raised); err == nil {
					rlim.Cur = wanted
				}
			}
		}
		if rlim.Cur <= uint64(target) {
			if rlim.Cur <= minFallbackHeadroomFD+10 {
				t.Fatalf("RLIMIT_NOFILE too low for fallback test: %d", rlim.Cur)
			}
			target = int(rlim.Cur) - minFallbackHeadroomFD //nolint:gosec // Bounded above by highFallbackTargetFD.
		}
	} else if capLimit := fallbackFDLimit(); capLimit <= target {
		if capLimit <= minFallbackHeadroomFD+10 {
			t.Fatalf("fallback fd limit too low for test: %d", capLimit)
		}
		target = capLimit - minFallbackHeadroomFD
	}
	// F_DUPFD duplicates to the lowest free descriptor >= target with FD_CLOEXEC cleared.
	// On macOS, XNU enforces kern.maxfilesperproc even when RLIMIT_NOFILE is higher or unlimited,
	// returning EINVAL for targets above the kernel cap; step down until the kernel accepts it.
	highFD := -1
	for candidate := target; candidate >= 32; candidate /= 2 {
		dupFD, err := unix.FcntlInt(uintptr(fd), unix.F_DUPFD, candidate) //nolint:gosec // fd is 3.
		if err == nil {
			highFD = dupFD
			target = candidate
			break
		}
		if !errors.Is(err, unix.EINVAL) && !errors.Is(err, unix.EMFILE) {
			t.Fatalf("F_DUPFD(%d, %d): %v", fd, candidate, err)
		}
	}
	if highFD < 0 {
		t.Fatalf("F_DUPFD(%d) failed down to fd 32", fd)
	}
	if err := unix.Close(fd); err != nil {
		t.Fatalf("close original fd %d: %v", fd, err)
	}
	if highFD < target {
		t.Fatalf("expected dup fd >= %d, got %d", target, highFD)
	}
}

func TestCloseInheritedFDsDropsListeningSocket(t *testing.T) {
	assertChildDropsListeningSocket(t, "1")
}

func TestCloseInheritedFDsFallbackDropsHighListeningSocket(t *testing.T) {
	assertChildDropsListeningSocket(t, "fallback")
}

func assertChildDropsListeningSocket(t *testing.T, mode string) {
	t.Helper()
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
	cmd.Env = append(os.Environ(), inheritedFDTestEnv+"="+mode)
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
