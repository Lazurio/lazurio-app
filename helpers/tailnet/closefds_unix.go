//go:build unix

package main

import (
	"math"
	"os"
	"strconv"

	"golang.org/x/sys/unix"
)

// defaultFallbackFDLimit is used only if both directory enumeration and OS limit queries fail.
const defaultFallbackFDLimit = 65536

// closeInheritedFDs closes every file descriptor above stdio (fd > 2) inherited across execve
// from the parent process. Electron/Chromium leaves sockets and profile files without FD_CLOEXEC
// and libuv's uv_spawn does not close them.
//
// Any descriptor that survived execve has FD_CLOEXEC cleared by POSIX, whereas Go's runtime opens
// its own internal descriptors (epoll, kqueue, cgroup readers) with FD_CLOEXEC set. Closing only
// descriptors with FD_CLOEXEC cleared therefore drops every inherited descriptor without disturbing
// Go's runtime.
func closeInheritedFDs() {
	closeInheritedFDsFrom([]string{"/proc/self/fd", "/dev/fd"})
}

func closeInheritedFDsFrom(fdDirs []string) {
	if fds, ok := readOpenFDs(fdDirs); ok {
		for _, fd := range fds {
			closeIfInherited(fd)
		}
		return
	}
	limit := fallbackFDLimit()
	for fd := 3; fd < limit; fd++ {
		closeIfInherited(fd)
	}
}

func closeIfInherited(fd int) {
	if fd <= 2 {
		return
	}
	flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0) //nolint:gosec // fd > 2 is non-negative.
	if err != nil {
		return
	}
	if flags&unix.FD_CLOEXEC == 0 {
		_ = unix.Close(fd)
	}
}

func readOpenFDs(fdDirs []string) ([]int, bool) {
	for _, dir := range fdDirs {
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
		return fds, true
	}
	return nil, false
}

func fallbackFDLimit() int {
	limit := 0
	var rlim unix.Rlimit
	if err := unix.Getrlimit(unix.RLIMIT_NOFILE, &rlim); err == nil {
		if rlim.Cur != unix.RLIM_INFINITY && rlim.Cur > 0 {
			limit = max(limit, clampFDLimit(rlim.Cur))
		}
		if rlim.Max != unix.RLIM_INFINITY && rlim.Max > 0 {
			limit = max(limit, clampFDLimit(rlim.Max))
		}
	}
	if osLimit := fallbackOSFDLimit(); osLimit > limit {
		limit = osLimit
	}
	if limit > 0 {
		return limit
	}
	return defaultFallbackFDLimit
}

func clampFDLimit(value uint64) int {
	if value > math.MaxInt32 {
		return math.MaxInt32
	}
	return int(value) //nolint:gosec // Bounded above by math.MaxInt32.
}
