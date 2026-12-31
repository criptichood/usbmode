package mirror

import "testing"

func TestParseAppList(t *testing.T) {
	raw := `[server] INFO: Device: [Xiaomi] Redmi Note 9 Pro (Android 12)
List of apps:
 * Camera                              com.android.camera
 - Telegram                            org.telegram.messenger
 - TikTok                              com.zhiliaoapp.musically
 - A very long application name that wraps around
                                        com.example.longapp
`
	apps := parseAppList(raw)
	if len(apps) != 4 {
		t.Fatalf("expected 4 apps, got %d: %+v", len(apps), apps)
	}
	if apps[0].Package != "com.android.camera" || apps[0].Name != "Camera" || !apps[0].System {
		t.Fatalf("unexpected system app parse: %+v", apps[0])
	}
	if apps[2].Package != "com.zhiliaoapp.musically" || apps[2].Name != "TikTok" {
		t.Fatalf("unexpected TikTok parse: %+v", apps[2])
	}
	if apps[3].Package != "com.example.longapp" || apps[3].Name != "A very long application name that wraps around" {
		t.Fatalf("unexpected wrapped app parse: %+v", apps[3])
	}
}

func TestParseCameraList(t *testing.T) {
	raw := `List of cameras:
    --camera-id=0    (back, 4080x3072, fps={30, 60}, zoom-range=[1.0, 8.0])
        - 1920x1080
        - 1280x720
      High speed capture (--camera-high-speed):
        - 1280x720 (fps={120, 240})
    --camera-id=1    (front, 3264x2448, fps={30})
        - 1920x1080
        - 1280x720
`
	cams := parseCameraList(raw)
	if len(cams) != 2 {
		t.Fatalf("expected 2 cameras, got %d: %+v", len(cams), cams)
	}
	if cams[0].ID != "0" || cams[0].Facing != "back" || cams[0].Active != "4080x3072" || len(cams[0].Sizes) != 2 {
		t.Fatalf("unexpected back camera parse: %+v", cams[0])
	}
	if cams[1].ID != "1" || cams[1].Facing != "front" {
		t.Fatalf("unexpected front camera parse: %+v", cams[1])
	}
}
