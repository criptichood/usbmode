//go:build darwin || linux

package main

import (
	"fmt"
	"os"
	"syscall"
)

// openSafeLogFile opens a log file without following symlinks (O_NOFOLLOW) and with mode 0600,
// preventing symlink-clobber attacks when the daemon runs elevated.
func openSafeLogFile(path string) (*os.File, error) {
	fd, err := syscall.Open(path, syscall.O_CREAT|syscall.O_WRONLY|syscall.O_TRUNC|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open log file %s: %w", path, err)
	}
	return os.NewFile(uintptr(fd), path), nil
}
