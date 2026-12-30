//go:build !linux

package main

import "net"

func verifyUnixPeerAllowed(_ net.Conn) error {
	return nil
}
