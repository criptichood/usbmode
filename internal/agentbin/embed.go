package agentbin

import (
	"embed"
	"fmt"
	"strings"
)

//go:embed bin/*
var embeddedFS embed.FS

// ForABI returns the static usbmode-agent ELF binary matching an Android CPU ABI
// (e.g., "arm64-v8a", "armeabi-v7a").
func ForABI(abi string) ([]byte, string, error) {
	normalized := strings.TrimSpace(strings.ToLower(abi))
	var filename string
	switch {
	case strings.HasPrefix(normalized, "arm64") || normalized == "aarch64":
		filename = "bin/usbmode-agent-arm64"
	case strings.HasPrefix(normalized, "armeabi") || strings.HasPrefix(normalized, "arm"):
		filename = "bin/usbmode-agent-armv7"
	default:
		return nil, "", fmt.Errorf("unsupported Android CPU ABI %q (supported: arm64-v8a, armeabi-v7a)", abi)
	}

	data, err := embeddedFS.ReadFile(filename)
	if err != nil {
		return nil, "", fmt.Errorf("embedded agent binary %s missing (run `make agent` first): %w", filename, err)
	}
	return data, filename, nil
}
