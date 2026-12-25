//go:build darwin || linux

package main

import (
	"syscall"
	"time"
)

// watchParentPID monitors the launching desktop app PID and triggers shutdown automatically
// if the desktop app exits or crashes, guaranteeing zero orphaned root daemons.
func watchParentPID(ppid int, stopCh <-chan struct{}, onParentGone func()) {
	if ppid <= 1 {
		return
	}
	ticker := time.NewTicker(1500 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-stopCh:
			return
		case <-ticker.C:
			// kill(pid, 0) returns ESRCH once the process no longer exists.
			if err := syscall.Kill(ppid, 0); err == syscall.ESRCH {
				onParentGone()
				return
			}
		}
	}
}
