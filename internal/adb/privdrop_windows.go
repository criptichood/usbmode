//go:build windows

package adb

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

func applySubprocessSecurity(cmd *exec.Cmd) error {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow: true,
	}
	return nil
}

func mkdirAsRealUser(dir string) error {
	return os.MkdirAll(dir, 0o755)
}

func chownToRealUser(_ string) error {
	return nil
}

func isForbiddenSystemPath(resolved string) bool {
	lower := strings.ToLower(filepath.Clean(resolved))
	// Reject UNC network paths (\\server\share)
	if strings.HasPrefix(lower, `\\`) {
		return true
	}
	roots := []string{
		os.Getenv("SystemRoot"),
		os.Getenv("WINDIR"),
		os.Getenv("ProgramFiles"),
		os.Getenv("ProgramFiles(x86)"),
		os.Getenv("ProgramData"),
		`C:\Windows`,
		`C:\Program Files`,
		`C:\Program Files (x86)`,
		`C:\ProgramData`,
	}
	for _, r := range roots {
		r = strings.TrimSpace(r)
		if r == "" {
			continue
		}
		prefix := strings.ToLower(filepath.Clean(r))
		if lower == prefix || strings.HasPrefix(lower, prefix+`\`) {
			return true
		}
	}
	return false
}
