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

func isForbiddenSystemPath(_ string) bool {
	return false
}
