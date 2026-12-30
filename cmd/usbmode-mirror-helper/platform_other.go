//go:build !darwin && !linux && !windows

package main

import (
	"fmt"
	"os"
)

func openSafeLogFile(path string) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open log file %s: %w", path, err)
	}
	return f, nil
}

func watchParentPID(_ int, _ <-chan struct{}, _ func()) {}
