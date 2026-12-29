package daemon

import (
	"context"
	"errors"
	"fmt"
	"testing"
)

func TestClassifyError(t *testing.T) {
	cases := []struct {
		err  error
		want string
	}{
		{errors.New("adb push agent: Permission denied /tmp/usbmode-agent-123"), ErrCodeAgentPushFailed},
		{errors.New("adb binary not found in PATH or standard platform-tools locations"), ErrCodeADBUnavailable},
		{errors.New("no Android USB devices detected (enable USB Debugging and reconnect cable)"), ErrCodeNoDevice},
		{errors.New("multiple devices connected (2); specify --serial"), ErrCodeMultipleDevices},
		{errors.New("adb shell getprop: error: device unauthorized. Allow USB debugging"), ErrCodeDeviceUnauthorized},
		{errors.New("device SER123 is offline (unlock and allow USB debugging)"), ErrCodeDeviceOffline},
		{errors.New(`device "SER123" not found`), ErrCodeDeviceNotFound},
		{errors.New("unsupported Android CPU ABI \"x86\""), ErrCodeABIUnsupported},
		{errors.New("virtual network card (TUN) mode requires elevated privileges: run with sudo"), ErrCodeAdminRequired},
		{fmt.Errorf("adb pull: %w", context.DeadlineExceeded), ErrCodeTimeout},
		{errors.New("adb push report.pdf: Permission denied"), ErrCodePermissionDenied},
		{errors.New("adb pull: remote object '/sdcard/x' does not exist"), ErrCodeFileNotFound},
		{errors.New("write failed: no space left on device"), ErrCodeStorageFull},
		{errors.New("read-only file system"), ErrCodeReadOnly},
		{errors.New("invalid mode \"bogus\""), ErrCodeInvalidRequest},
		{errors.New("unauthorized"), ErrCodeDaemonUnauthorized},
		{errors.New("tunnel is already active or connecting"), ErrCodeTunnelActive},
		{errors.New("daemon is shutting down"), ErrCodeDaemonShuttingDown},
		{errors.New("some unrecognized internal failure"), ErrCodeOperationFailed},
		{nil, ""},
	}
	for _, tc := range cases {
		if got := classifyError(tc.err); got != tc.want {
			t.Errorf("classifyError(%v) = %q, want %q", tc.err, got, tc.want)
		}
	}
}
