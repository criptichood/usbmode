package adb

import "testing"

func TestParseStaleForwards(t *testing.T) {
	output := `SER123 tcp:5555 localabstract:usbmode_0123456789abcdef
SER123 tcp:6000 tcp:8080
OTHER tcp:7000 localabstract:usbmode_deadbeef
OTHER tcp:7001 localabstract:scrcpy
`
	got := parseStaleForwards(output)
	if len(got) != 2 {
		t.Fatalf("expected 2 stale USBMode forwards, got %d: %+v", len(got), got)
	}
	if got[0].Serial != "SER123" || got[0].Local != "tcp:5555" || got[0].Remote != "localabstract:usbmode_0123456789abcdef" {
		t.Fatalf("unexpected first stale forward: %+v", got[0])
	}
	if got[1].Serial != "OTHER" || got[1].Local != "tcp:7000" {
		t.Fatalf("unexpected second stale forward: %+v", got[1])
	}
}
