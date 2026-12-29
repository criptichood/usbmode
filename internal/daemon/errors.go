package daemon

import (
	"context"
	"errors"
	"net/http"
	"os"
	"strings"
)

// Machine-readable API error codes shared with the desktop UI so user-facing
// error explanations do not depend on fragile English substring matching.
const (
	ErrCodeInvalidRequest     = "INVALID_REQUEST"
	ErrCodeTunnelActive       = "TUNNEL_ALREADY_ACTIVE"
	ErrCodeDaemonShuttingDown = "DAEMON_SHUTTING_DOWN"
	ErrCodeConnectFailed      = "CONNECT_FAILED"
	ErrCodeAgentPushFailed    = "AGENT_PUSH_FAILED"
	ErrCodeDeviceUnauthorized = "USB_UNAUTHORIZED"
	ErrCodeNoDevice           = "NO_DEVICE"
	ErrCodeMultipleDevices    = "MULTIPLE_DEVICES"
	ErrCodeDeviceOffline      = "DEVICE_OFFLINE"
	ErrCodeDeviceNotFound     = "DEVICE_NOT_FOUND"
	ErrCodeDeviceDisconnected = "DEVICE_DISCONNECTED"
	ErrCodeABIUnsupported     = "ABI_UNSUPPORTED"
	ErrCodeADBUnavailable     = "ADB_UNAVAILABLE"
	ErrCodeAdminRequired      = "ADMIN_REQUIRED"
	ErrCodePermissionDenied   = "PERMISSION_DENIED"
	ErrCodeFileNotFound       = "FILE_NOT_FOUND"
	ErrCodeStorageFull        = "STORAGE_FULL"
	ErrCodeReadOnly           = "READ_ONLY"
	ErrCodeTimeout            = "TIMEOUT"
	ErrCodeTransferFailed     = "TRANSFER_FAILED"
	ErrCodeOperationFailed    = "OPERATION_FAILED"
	ErrCodeBatchPartial       = "BATCH_PARTIAL"
	ErrCodeDaemonUnauthorized = "DAEMON_UNAUTHORIZED"
	ErrCodeDaemonForbidden    = "DAEMON_FORBIDDEN"
)

// classifyError maps an internal error to a stable API error code.
func classifyError(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return ErrCodeTimeout
	}
	lower := strings.ToLower(err.Error())

	switch {
	case lower == "":
		return ErrCodeOperationFailed
	case strings.Contains(lower, "usbmode-agent") && strings.Contains(lower, "permission denied"):
		return ErrCodeAgentPushFailed
	case strings.Contains(lower, "adb binary not found"):
		return ErrCodeADBUnavailable
	case strings.Contains(lower, "no android usb devices") ||
		strings.Contains(lower, "no authorized android usb device"):
		return ErrCodeNoDevice
	case strings.Contains(lower, "multiple devices connected"):
		return ErrCodeMultipleDevices
	case strings.Contains(lower, "could not detect cpu abi") ||
		strings.Contains(lower, "unsupported android cpu abi"):
		return ErrCodeABIUnsupported
	case strings.Contains(lower, "device offline") ||
		strings.Contains(lower, `state "offline"`) ||
		strings.Contains(lower, "is offline"):
		return ErrCodeDeviceOffline
	case lower == "unauthorized":
		return ErrCodeDaemonUnauthorized
	case strings.Contains(lower, "device unauthorized") ||
		strings.Contains(lower, "allow usb debugging") ||
		strings.Contains(lower, "check rsa prompt") ||
		strings.Contains(lower, "authorize this computer") ||
		strings.Contains(lower, "usb debugging prompt") ||
		(strings.Contains(lower, "adb") && strings.Contains(lower, "unauthorized")):
		return ErrCodeDeviceUnauthorized
	case strings.Contains(lower, "not found") &&
		(strings.Contains(lower, `device "`) || strings.Contains(lower, "device not found")):
		return ErrCodeDeviceNotFound
	case strings.Contains(lower, "already active") || strings.Contains(lower, "already connecting"):
		return ErrCodeTunnelActive
	case strings.Contains(lower, "shutting down"):
		return ErrCodeDaemonShuttingDown
	case strings.Contains(lower, "privilege") ||
		strings.Contains(lower, "run with `sudo") ||
		strings.Contains(lower, "operation not permitted") ||
		strings.Contains(lower, "must be run as root") ||
		strings.Contains(lower, "requires root") ||
		strings.Contains(lower, "insufficient permissions") ||
		strings.Contains(lower, "wintun.dll not found"):
		return ErrCodeAdminRequired
	case strings.Contains(lower, "no space left") ||
		strings.Contains(lower, "storage full") ||
		strings.Contains(lower, "insufficient storage"):
		return ErrCodeStorageFull
	case strings.Contains(lower, "read-only file system"):
		return ErrCodeReadOnly
	case strings.Contains(lower, "no such file or directory") ||
		strings.Contains(lower, "file not found") ||
		strings.Contains(lower, "does not exist"):
		return ErrCodeFileNotFound
	case strings.Contains(lower, "permission denied") || errors.Is(err, os.ErrPermission):
		return ErrCodePermissionDenied
	case strings.Contains(lower, "timed out") ||
		strings.Contains(lower, "timeout") ||
		strings.Contains(lower, "deadline exceeded"):
		return ErrCodeTimeout
	case strings.Contains(lower, "invalid") ||
		strings.Contains(lower, "unsafe") ||
		strings.Contains(lower, "traversal") ||
		strings.Contains(lower, "forbidden") ||
		strings.Contains(lower, "not allowed") ||
		strings.Contains(lower, "escapes") ||
		strings.Contains(lower, "must be absolute") ||
		strings.Contains(lower, "is required") ||
		strings.Contains(lower, "is empty") ||
		strings.Contains(lower, "must be between") ||
		strings.Contains(lower, "must be") ||
		strings.Contains(lower, "cannot pull an entire storage root") ||
		strings.Contains(lower, "refusing to delete") ||
		strings.Contains(lower, "unexpected adb forward"):
		return ErrCodeInvalidRequest
	case strings.Contains(lower, "adb") || strings.Contains(lower, "tunnel") ||
		strings.Contains(lower, "connect") || strings.Contains(lower, "agent"):
		return ErrCodeConnectFailed
	default:
		return ErrCodeOperationFailed
	}
}

func writeAPIError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{
		"error": message,
		"code":  code,
	})
}

func writeClassifiedError(w http.ResponseWriter, status int, err error) {
	writeAPIError(w, status, classifyError(err), err.Error())
}
