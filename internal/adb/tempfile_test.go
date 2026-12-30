package adb

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWriteTempFileForRealUserIsReadable(t *testing.T) {
	name, err := WriteTempFileForRealUser("usbmode-agent-*", []byte("agent-bytes"))
	if err != nil {
		t.Fatalf("WriteTempFileForRealUser: %v", err)
	}
	t.Cleanup(func() { _ = os.Remove(name) })

	if !strings.Contains(filepath.Base(name), "usbmode-agent-") {
		t.Fatalf("unexpected temp file name %q", name)
	}
	got, err := os.ReadFile(name)
	if err != nil {
		t.Fatalf("read staged file: %v", err)
	}
	if string(got) != "agent-bytes" {
		t.Fatalf("staged content = %q, want %q", got, "agent-bytes")
	}
}

func TestFinalizeTempFile(t *testing.T) {
	f, err := os.CreateTemp("", "usbmode-finalize-*")
	if err != nil {
		t.Fatalf("CreateTemp: %v", err)
	}
	name := f.Name()
	t.Cleanup(func() { _ = os.Remove(name) })
	if _, err := f.Write([]byte("streamed")); err != nil {
		t.Fatalf("write: %v", err)
	}
	if err := FinalizeTempFileForRealUser(f); err != nil {
		_ = f.Close()
		t.Fatalf("FinalizeTempFileForRealUser: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	got, err := os.ReadFile(name)
	if err != nil || string(got) != "streamed" {
		t.Fatalf("read finalized file = %q, %v", got, err)
	}
}
