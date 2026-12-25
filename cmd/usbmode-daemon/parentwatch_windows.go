//go:build windows

package main

import (
	"time"

	"golang.org/x/sys/windows"
)

const stillActive uint32 = 259

func watchParentPID(ppid int, stopCh <-chan struct{}, onParentGone func()) {
	if ppid <= 0 {
		return
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(ppid))
	if err != nil {
		return
	}
	defer windows.CloseHandle(h)

	ticker := time.NewTicker(1500 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-stopCh:
			return
		case <-ticker.C:
			var code uint32
			if err := windows.GetExitCodeProcess(h, &code); err != nil || code != stillActive {
				onParentGone()
				return
			}
		}
	}
}
