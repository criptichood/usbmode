//go:build !darwin && !linux

package osnet

import "errors"

// DefaultTUNName returns the virtual adapter name for future platforms (e.g. Windows Wintun).
func DefaultTUNName() string {
	return "USBMode"
}

// CheckPrivileges checks privileges on unsupported platforms.
func CheckPrivileges() error {
	return errors.New("TUN virtual network card mode is not yet implemented for this OS (Phase 4: Windows Wintun); use --mode proxy")
}

// ConfigureTUN is a placeholder for Phase 4 Windows Wintun integration.
func ConfigureTUN(cfg Config) (*RouteHandle, error) {
	return nil, errors.New("TUN virtual network card mode is not yet implemented for this OS; use --mode proxy")
}
