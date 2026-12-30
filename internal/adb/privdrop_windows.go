//go:build windows

package adb

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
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

func chownFileToRealUser(_ *os.File) error {
	return nil
}

// expandWindowsLongPath resolves 8.3 short names (e.g. C:\PROGRA~1\...) to their full
// canonical long path so system-directory blocklists cannot be bypassed via short names.
func expandWindowsLongPath(p string) string {
	inPtr, err := windows.UTF16PtrFromString(p)
	if err != nil {
		return p
	}
	buf := make([]uint16, 260)
	for {
		n, err := windows.GetLongPathName(inPtr, &buf[0], uint32(len(buf)))
		if err != nil || n == 0 {
			return p
		}
		if int(n) < len(buf) {
			return windows.UTF16ToString(buf[:n])
		}
		buf = make([]uint16, n+1)
	}
}

func hasWindowsReparseComponent(p string) bool {
	cur := filepath.Clean(p)
	for {
		if ptr, err := windows.UTF16PtrFromString(cur); err == nil {
			if attrs, err := windows.GetFileAttributes(ptr); err == nil {
				if attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
					return true
				}
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return false
		}
		cur = parent
	}
}

// validatePlatformLocalHostPath enforces Windows-specific path safety:
// blocks NT device namespaces, NTFS Alternate Data Streams, reparse-point escapes,
// and 8.3 short-name bypasses of protected system directories.
func validatePlatformLocalHostPath(raw, cleaned, resolved string) error {
	if strings.HasPrefix(raw, `\\?\`) || strings.HasPrefix(raw, `\\.\`) || strings.HasPrefix(raw, `\??\`) {
		return errors.New("Windows device namespace paths are not allowed")
	}
	// Block NTFS Alternate Data Streams (any ':' after the drive prefix "X:").
	if len(cleaned) > 2 && strings.ContainsRune(cleaned[2:], ':') {
		return errors.New("NTFS alternate data streams are not allowed")
	}
	if hasWindowsReparseComponent(cleaned) {
		return fmt.Errorf("reparse points / junctions are not allowed in local path %q", cleaned)
	}
	longCleaned := expandWindowsLongPath(cleaned)
	longResolved := expandWindowsLongPath(resolved)
	if isForbiddenSystemPath(longCleaned) || isForbiddenSystemPath(longResolved) {
		return fmt.Errorf("access to protected system path %q is forbidden", cleaned)
	}
	return nil
}

func isForbiddenSystemPath(resolved string) bool {
	lower := strings.ToLower(filepath.Clean(resolved))
	// Reject UNC network paths (\\server\share) and device namespaces.
	if strings.HasPrefix(lower, `\\`) || strings.HasPrefix(lower, `\??\`) {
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
		// Also check 8.3-expanded root if the env var itself used a short path.
		longPrefix := strings.ToLower(filepath.Clean(expandWindowsLongPath(r)))
		if longPrefix != prefix && (lower == longPrefix || strings.HasPrefix(lower, longPrefix+`\`)) {
			return true
		}
	}
	return false
}
