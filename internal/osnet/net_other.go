//go:build !darwin && !linux && !windows

package osnet

import "errors"

// DefaultTUNName returns the default virtual adapter name for other platforms.
func DefaultTUNName() string {
	return "usbmode0"
}

// CheckPrivileges checks privileges on unsupported platforms.
func CheckPrivileges() error {
	return errors.New("TUN virtual network card mode is not implemented for this OS; use --mode proxy")
}

// ConfigureTUN is a fallback stub for unsupported operating systems.
func ConfigureTUN(cfg Config) (*RouteHandle, error) {
	return nil, errors.New("TUN virtual network card mode is not implemented for this OS; use --mode proxy")
}
