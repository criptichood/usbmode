package osnet

import (
	"errors"
	"testing"
)

func TestRouteHandleTeardownIsNilSafe(t *testing.T) {
	var h *RouteHandle
	if err := h.Teardown(); err != nil {
		t.Fatalf("nil RouteHandle.Teardown() = %v, want nil", err)
	}
	if err := (&RouteHandle{}).Teardown(); err != nil {
		t.Fatalf("empty RouteHandle.Teardown() = %v, want nil", err)
	}
}

func TestRouteHandleTeardownRunsOnceAndCachesError(t *testing.T) {
	calls := 0
	wantErr := errors.New("teardown warning")
	h := &RouteHandle{
		IfaceName: "utun9",
		cleanup: func() error {
			calls++
			return wantErr
		},
	}
	for i := 0; i < 3; i++ {
		if err := h.Teardown(); !errors.Is(err, wantErr) {
			t.Fatalf("Teardown call %d error = %v, want %v", i, err, wantErr)
		}
	}
	if calls != 1 {
		t.Fatalf("cleanup called %d times, want 1", calls)
	}
}
