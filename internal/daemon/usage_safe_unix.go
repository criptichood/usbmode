//go:build darwin || linux

package daemon

import (
	"errors"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// openUsageReadOnlyNoFollow opens path without following symlinks, without blocking on FIFOs,
// and with O_CLOEXEC, verifying the opened descriptor refers to a regular file.
func openUsageReadOnlyNoFollow(path string) (*os.File, error) {
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), path)
	fi, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	if !fi.Mode().IsRegular() {
		_ = f.Close()
		return nil, errors.New("usage file is not a regular file")
	}
	return f, nil
}

// ensureSafeUsageDir verifies dir is a real directory (not a symlink) without ever chowning
// an already-existing directory. Only newly created directories are fchowned to SUDO_USER.
func ensureSafeUsageDir(dir string) error {
	fi, err := os.Lstat(dir)
	if err == nil {
		if fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
			return fmt.Errorf("refusing symlink or non-directory usage dir %q", dir)
		}
		return nil
	}
	if !os.IsNotExist(err) {
		return err
	}
	parent := filepath.Dir(dir)
	if pfi, perr := os.Lstat(parent); perr == nil && pfi.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refusing symlink parent for usage dir %q", dir)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	fd, err := syscall.Open(dir, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	df := os.NewFile(uintptr(fd), dir)
	defer df.Close()
	fchownToInvokingUser(df)
	return nil
}

// isSymlinkOrNonRegular reports whether an existing path is a symlink or non-regular file.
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

// fchownToInvokingUser best-effort fchowns an already-open *os.File to SUDO_USER when running as root.
// Using f.Chown (fchown(2)) avoids any symlink-following TOCTOU on the path.
func fchownToInvokingUser(f *os.File) {
	if f == nil || os.Geteuid() != 0 {
		return
	}
	sudoUser := strings.TrimSpace(os.Getenv("SUDO_USER"))
	if sudoUser == "" || sudoUser == "root" {
		return
	}
	u, err := user.Lookup(sudoUser)
	if err != nil || u == nil {
		return
	}
	uid, err1 := strconv.Atoi(u.Uid)
	gid, err2 := strconv.Atoi(u.Gid)
	if err1 != nil || err2 != nil || uid <= 0 {
		return
	}
	_ = f.Chown(uid, gid)
}
