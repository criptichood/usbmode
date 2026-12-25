package adb

import "testing"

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
		"/sdcard/../../etc/hosts",
		"/sdcard/bad\nname",
	}
	for _, input := range invalid {
		if got, err := SanitizeRemotePath(input); err == nil {
			t.Fatalf("expected error for %q, got %q", input, got)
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
