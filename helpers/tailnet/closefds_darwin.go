//go:build darwin

package main

import "golang.org/x/sys/unix"

func fallbackOSFDLimit() int {
	maxFiles, err := unix.SysctlUint32("kern.maxfilesperproc")
	if err != nil || maxFiles == 0 {
		return 0
	}
	return clampFDLimit(uint64(maxFiles))
}
