//go:build unix

package main

import (
	"os"
	"strconv"

	"golang.org/x/sys/unix"
)

// maxFallbackFD caps the descriptor scan when neither /proc/self/fd nor /dev/fd can be read.
const maxFallbackFD = 65536

// closeInheritedFDs closes every file descriptor above stdio (fd > 2) inherited across execve
// from the parent process. Electron/Chromium leaves sockets and profile files without FD_CLOEXEC
// and libuv's uv_spawn does not close them.
//
// Any descriptor that survived execve has FD_CLOEXEC cleared by POSIX, whereas Go's runtime opens
// its own internal descriptors (epoll, kqueue, cgroup readers) with FD_CLOEXEC set. Closing only
// descriptors with FD_CLOEXEC cleared therefore drops every inherited descriptor without disturbing
// Go's runtime.
func closeInheritedFDs() {
	for _, fd := range listOpenFDs() {
		if fd <= 2 {
			continue
		}
		flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0) //nolint:gosec // fd > 2 is non-negative.
		if err != nil {
			continue
		}
		if flags&unix.FD_CLOEXEC == 0 {
			_ = unix.Close(fd)
		}
	}
}

func listOpenFDs() []int {
	for _, dir := range []string{"/proc/self/fd", "/dev/fd"} {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		fds := make([]int, 0, len(entries))
		for _, entry := range entries {
			fd, err := strconv.Atoi(entry.Name())
			if err == nil && fd > 2 {
				fds = append(fds, fd)
			}
		}
		return fds
	}
	limit := maxFallbackFD
	var rlim unix.Rlimit
	if err := unix.Getrlimit(unix.RLIMIT_NOFILE, &rlim); err == nil && rlim.Cur > 0 && rlim.Cur < uint64(limit) {
		limit = int(rlim.Cur) //nolint:gosec // Bounded above by maxFallbackFD (65536).
	}
	fds := make([]int, 0, limit)
	for fd := 3; fd < limit; fd++ {
		fds = append(fds, fd)
	}
	return fds
}
