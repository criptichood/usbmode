//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
)

// openSafeLogFile opens the Windows daemon log file without following symlinks or
// reparse points (FILE_FLAG_OPEN_REPARSE_POINT + handle verification before truncating).
func openSafeLogFile(path string) (*os.File, error) {
	// Reject if the immediate parent directory is itself a reparse point / junction.
	if dirPtr, err := windows.UTF16PtrFromString(filepath.Dir(path)); err == nil {
		if attrs, err := windows.GetFileAttributes(dirPtr); err == nil {
			if attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
				return nil, fmt.Errorf("refusing reparse-point log directory for %s", path)
			}
		}
	}

	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, fmt.Errorf("invalid log path %s: %w", path, err)
	}
	h, err := windows.CreateFile(
		p,
		windows.GENERIC_WRITE,
		windows.FILE_SHARE_READ,
		nil,
		windows.OPEN_ALWAYS,
		windows.FILE_ATTRIBUTE_NORMAL|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		return nil, fmt.Errorf("open log file %s: %w", path, err)
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil {
		_ = windows.CloseHandle(h)
		return nil, fmt.Errorf("inspect log file %s: %w", path, err)
	}
	if info.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY) != 0 {
		_ = windows.CloseHandle(h)
		return nil, fmt.Errorf("refusing reparse point or directory log file %s", path)
	}
	f := os.NewFile(uintptr(h), path)
	if err := f.Truncate(0); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("truncate log file %s: %w", path, err)
	}
	if _, err := f.Seek(0, 0); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("seek log file %s: %w", path, err)
	}
	return f, nil
}
