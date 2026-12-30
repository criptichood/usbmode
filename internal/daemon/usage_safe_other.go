//go:build !darwin && !linux && !windows

package daemon

import (
	"errors"
	"fmt"
	"os"
)

func openUsageReadOnlyNoFollow(path string) (*os.File, error) {
	fi, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if fi.Mode()&os.ModeSymlink != 0 || !fi.Mode().IsRegular() {
		return nil, errors.New("usage file is not a regular file")
	}
	return os.Open(path)
}

func ensureSafeUsageDir(dir string) error {
	if fi, err := os.Lstat(dir); err == nil {
		if fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
			return fmt.Errorf("refusing symlink or non-directory usage dir %q", dir)
		}
		return nil
	}
	return os.MkdirAll(dir, 0o700)
}

func isSymlinkOrNonRegular(path string) (bool, error) {
	fi, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return fi.Mode()&os.ModeSymlink != 0 || !fi.Mode().IsRegular(), nil
}

func fchownToInvokingUser(_ *os.File) {}
