package adb

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestSanitizeRemotePath(t *testing.T) {
	valid := map[string]string{
		"":                         "/storage/emulated/0",
		"/sdcard":                  "/storage/emulated/0",
		"/sdcard/Download/":        "/storage/emulated/0/Download",
		"/sdcard/DCIM/../Download": "/storage/emulated/0/Download",
		"/storage/emulated/0/Docs": "/storage/emulated/0/Docs",
		"Download/file.pdf":        "/storage/emulated/0/Download/file.pdf",
		"/storage/9C33-6BBD":       "/storage/9C33-6BBD",
		"/storage/9C33-6BBD/Music": "/storage/9C33-6BBD/Music",
	}
	for input, want := range valid {
		got, err := SanitizeRemotePath(input)
		if err != nil || got != want {
			t.Fatalf("SanitizeRemotePath(%q) = (%q, %v), want (%q, nil)", input, got, err, want)
		}
	}

	invalid := []string{
		"/etc/passwd",
		"/data/local/tmp",
		"/storage/self",
		"/storage/emulated",
		"/storage/knox-emulated/0",
		"/sdcard/../../etc/hosts",
		"../../etc/passwd",
		"Download/../../etc/passwd",
		`/sdcard/..\evil.txt`,
		"/sdcard/bad\nname",
	}
	for _, input := range invalid {
		if got, err := SanitizeRemotePath(input); err == nil {
			t.Fatalf("expected error for %q, got %q", input, got)
		}
	}
}

func TestValidateLocalFilenameAndHostPath(t *testing.T) {
	badNames := []string{"", ".", "..", `..\evil.exe`, "a/b.txt", "CON", "NUL.txt", "COM1", "bad\nfile"}
	for _, name := range badNames {
		if err := validateLocalFilename(name); err == nil {
			t.Fatalf("expected error for unsafe filename %q", name)
		}
	}
	if err := validateLocalFilename("report (1).pdf"); err != nil {
		t.Fatalf("unexpected error for valid filename: %v", err)
	}

	tmpDir := t.TempDir()
	okPath := filepath.Join(tmpDir, "test.pdf")
	if _, err := ValidateLocalHostPath(okPath); err != nil {
		t.Fatalf("expected temp path %q to be allowed: %v", okPath, err)
	}

	if _, err := ValidateLocalHostPath("relative/file.txt"); err == nil {
		t.Fatalf("expected error for relative local path")
	}
	if _, err := ValidateLocalHostPath(`\\attacker\share\file.txt`); err == nil {
		t.Fatalf("expected error for UNC path")
	}

	if runtime.GOOS != "windows" {
		if _, err := ValidateLocalHostPath("/etc/passwd"); err == nil {
			t.Fatalf("expected error for protected /etc/passwd")
		}
		// Symlink escaping from temp dir into /etc must also be rejected.
		link := filepath.Join(tmpDir, "etc-link")
		if err := os.Symlink("/etc", link); err == nil {
			if _, err := ValidateLocalHostPath(filepath.Join(link, "hosts")); err == nil {
				t.Fatalf("expected error for symlink pointing into /etc")
			}
		}
	}
}

func TestParseStatListing(t *testing.T) {
	sample := `
regular file|36358|1690499566|./Car Sale Agreement.pdf
directory|53248|1796577822|./Download
regular file|1024|1700000000|./a|pipe|name.txt
directory|3488|1729127386|./Alarms
`
	entries := parseStatListing("/storage/emulated/0", sample)
	if len(entries) != 4 {
		t.Fatalf("expected 4 entries, got %d", len(entries))
	}
	if !entries[0].IsDir || entries[0].Name != "Alarms" {
		t.Fatalf("expected Alarms dir first, got %+v", entries[0])
	}
	if !entries[1].IsDir || entries[1].Name != "Download" {
		t.Fatalf("expected Download dir second, got %+v", entries[1])
	}
	if entries[2].IsDir || entries[2].Name != "a|pipe|name.txt" || entries[2].Path != "/storage/emulated/0/a|pipe|name.txt" {
		t.Fatalf("expected pipe-name file third, got %+v", entries[2])
	}
	if entries[3].Name != "Car Sale Agreement.pdf" || entries[3].Size != 36358 {
		t.Fatalf("expected Car Sale Agreement.pdf fourth, got %+v", entries[3])
	}
}
