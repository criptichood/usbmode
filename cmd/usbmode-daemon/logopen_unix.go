//go:build darwin || linux

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// openSafeLogFile opens a log file without following symlinks (O_NOFOLLOW), with O_CLOEXEC
// so child processes cannot inherit the writable log FD, and verifies the parent directory
// is a real directory (not a symlink) before opening.
func openSafeLogFile(path string) (*os.File, error) {
	dir := filepath.Dir(path)
	if fi, err := os.Lstat(dir); err != nil {
		return nil, fmt.Errorf("stat log directory %s: %w", dir, err)
	} else if fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
		return nil, fmt.Errorf("refusing symlink or non-directory log dir %s", dir)
	}
	fd, err := syscall.Open(
		path,
		syscall.O_CREAT|syscall.O_WRONLY|syscall.O_TRUNC|syscall.O_NOFOLLOW|syscall.O_CLOEXEC,
		0o600,
	)
	if err != nil {
		return nil, fmt.Errorf("open log file %s: %w", path, err)
	}
	return os.NewFile(uintptr(fd), path), nil
}
