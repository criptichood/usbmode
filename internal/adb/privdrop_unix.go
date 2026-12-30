//go:build darwin || linux

package adb

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
)

type dropCredentials struct {
	uid    uint32
	gid    uint32
	groups []uint32
	home   string
}

func resolveDropCredentials() (dropCredentials, bool) {
	if os.Geteuid() != 0 {
		return dropCredentials{}, false
	}
	sudoUser := strings.TrimSpace(os.Getenv("SUDO_USER"))
	if sudoUser == "" || sudoUser == "root" {
		return dropCredentials{}, false
	}
	u, err := user.Lookup(sudoUser)
	if err != nil || u == nil {
		return dropCredentials{}, false
	}
	uid64, err := strconv.ParseUint(u.Uid, 10, 32)
	if err != nil || uid64 == 0 {
		return dropCredentials{}, false
	}
	gid64, err := strconv.ParseUint(u.Gid, 10, 32)
	if err != nil {
		return dropCredentials{}, false
	}
	var groups []uint32
	if gids, err := u.GroupIds(); err == nil {
		for _, gs := range gids {
			if g, err := strconv.ParseUint(gs, 10, 32); err == nil {
				groups = append(groups, uint32(g))
			}
		}
	}
	return dropCredentials{
		uid:    uint32(uid64),
		gid:    uint32(gid64),
		groups: groups,
		home:   u.HomeDir,
	}, true
}

func isRootSafeBinary(binPath string) bool {
	resolved, err := filepath.EvalSymlinks(binPath)
	if err != nil {
		return false
	}
	st, err := os.Stat(resolved)
	if err != nil || st.IsDir() {
		return false
	}
	// Reject group- or world-writable binaries when running as root without privilege drop.
	if st.Mode().Perm()&0o022 != 0 {
		return false
	}
	sys, ok := st.Sys().(*syscall.Stat_t)
	if !ok {
		return false
	}
	return sys.Uid == 0
}

// applySubprocessSecurity drops root privileges to SUDO_USER before executing adb,
// preventing local privilege escalation through user-writable adb binaries or file ops.
func applySubprocessSecurity(cmd *exec.Cmd) error {
	if os.Geteuid() != 0 {
		return nil
	}
	if creds, ok := resolveDropCredentials(); ok {
		cmd.SysProcAttr = &syscall.SysProcAttr{
			Credential: &syscall.Credential{
				Uid:    creds.uid,
				Gid:    creds.gid,
				Groups: creds.groups,
			},
		}
		return nil
	}
	if !isRootSafeBinary(cmd.Path) {
		return fmt.Errorf("refusing to execute user-writable binary %q as root without SUDO_USER", cmd.Path)
	}
	return nil
}

// mkdirAsRealUser creates a local host directory under the unprivileged user's credentials
// when the daemon is elevated as root, ensuring kernel permission checks and user ownership.
func mkdirAsRealUser(dir string) error {
	if os.Geteuid() != 0 {
		return os.MkdirAll(dir, 0o755)
	}
	creds, ok := resolveDropCredentials()
	if !ok {
		return errors.New("refusing to create host directories as root without SUDO_USER")
	}
	cmd := exec.Command("/bin/mkdir", "-p", "--", dir)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Credential: &syscall.Credential{
			Uid:    creds.uid,
			Gid:    creds.gid,
			Groups: creds.groups,
		},
	}
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("mkdir %s: %w (%s)", dir, err, strings.TrimSpace(string(out)))
	}
	return nil
}

// chownFileToRealUser hands an open host temp file to the unprivileged SUDO_USER via
// fchown(2) before closing it, avoiding any symlink-following TOCTOU on the path.
func chownFileToRealUser(f *os.File) error {
	if f == nil || os.Geteuid() != 0 {
		return nil
	}
	creds, ok := resolveDropCredentials()
	if !ok {
		return nil
	}
	if err := f.Chown(int(creds.uid), int(creds.gid)); err != nil {
		return fmt.Errorf("fchown %s to %d:%d: %w", f.Name(), creds.uid, creds.gid, err)
	}
	return nil
}

func validatePlatformLocalHostPath(_, _, _ string) error {
	return nil
}

func isForbiddenSystemPath(resolved string) bool {
	clean := filepath.Clean(resolved)
	if runtime.GOOS == "darwin" {
		clean = strings.ToLower(clean)
	}
	forbidden := []string{
		"/etc",
		"/private/etc",
		"/System",
		"/Library",
		"/usr",
		"/bin",
		"/sbin",
		"/boot",
		"/root",
		"/private/var/root",
		"/proc",
		"/sys",
		"/dev",
		"/var/spool",
		"/private/var/spool",
		"/var/db",
		"/private/var/db",
	}
	for _, prefix := range forbidden {
		if runtime.GOOS == "darwin" {
			prefix = strings.ToLower(prefix)
		}
		if clean == prefix || strings.HasPrefix(clean, prefix+"/") {
			return true
		}
	}
	return false
}
