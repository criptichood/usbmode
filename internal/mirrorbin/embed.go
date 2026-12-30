package mirrorbin

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"fmt"
)

const (
	// ScrcpyVersion is the pinned upstream Genymobile/scrcpy release version.
	ScrcpyVersion = "5.2"

	// ScrcpyServerSHA256 is the verified SHA-256 digest of scrcpy-server-v5.2.
	ScrcpyServerSHA256 = "24c077cb675b72adfa759e9d46a561585201a999fba172e196de85c71aae7e56"

	// RemoteServerPath is where the server JAR is cached on the Android device.
	RemoteServerPath = "/data/local/tmp/usbmode-scrcpy-server-v5.2"
)

//go:embed bin/scrcpy-server-v5.2
var scrcpyServerBytes []byte

// ServerBinary returns the embedded scrcpy-server binary after verifying its SHA-256 digest.
func ServerBinary() ([]byte, error) {
	if len(scrcpyServerBytes) == 0 {
		return nil, fmt.Errorf("embedded scrcpy-server-%s is empty", ScrcpyVersion)
	}
	sum := sha256.Sum256(scrcpyServerBytes)
	got := hex.EncodeToString(sum[:])
	if got != ScrcpyServerSHA256 {
		return nil, fmt.Errorf("scrcpy-server-%s SHA-256 mismatch: got %s, want %s", ScrcpyVersion, got, ScrcpyServerSHA256)
	}
	return scrcpyServerBytes, nil
}
