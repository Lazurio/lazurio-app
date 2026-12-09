//go:build unix && !darwin

package main

func fallbackOSFDLimit() int {
	return 0
}
