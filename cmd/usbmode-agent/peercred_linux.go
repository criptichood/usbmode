//go:build linux

package main

import (
	"fmt"
	"net"
	"os"

	"golang.org/x/sys/unix"
)

// verifyUnixPeerAllowed inspects SO_PEERCRED on an accepted abstract Unix socket
// connection and rejects any peer UID that is neither our own UID (e.g. adb shell) nor root.
func verifyUnixPeerAllowed(conn net.Conn) error {
	uc, ok := conn.(*net.UnixConn)
	if !ok {
		return nil
	}
	raw, err := uc.SyscallConn()
	if err != nil {
		return fmt.Errorf("syscall conn: %w", err)
	}
	var cred *unix.Ucred
	var credErr error
	if err := raw.Control(func(fd uintptr) {
		cred, credErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	}); err != nil {
		return fmt.Errorf("control fd: %w", err)
	}
	if credErr != nil {
		return fmt.Errorf("SO_PEERCRED: %w", credErr)
	}
	myUID := uint32(os.Getuid())
	if cred.Uid != myUID && cred.Uid != 0 {
		return fmt.Errorf("rejected unauthorized peer uid=%d (expected %d or 0)", cred.Uid, myUID)
	}
	return nil
}
