//go:build !darwin && !linux && !windows

package adb

import (
	"os"
	"os/exec"
)

func applySubprocessSecurity(_ *exec.Cmd) error {
	return nil
}

func mkdirAsRealUser(dir string) error {
	return os.MkdirAll(dir, 0o755)
}

func chownFileToRealUser(_ *os.File) error {
	return nil
}

func validatePlatformLocalHostPath(_, _, _ string) error {
	return nil
}

func isForbiddenSystemPath(_ string) bool {
	return false
}
