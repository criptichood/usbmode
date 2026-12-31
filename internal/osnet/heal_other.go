//go:build !darwin

package osnet

// HealStaleState is a no-op on platforms without macOS scutil dynamic-store state.
func HealStaleState() error { return nil }
