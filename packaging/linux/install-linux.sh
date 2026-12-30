#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> Installing Android USB udev rules for USBMode..."
sudo rm -f /etc/udev/rules.d/99-usbmode-android.rules
sudo cp "$SCRIPT_DIR/51-usbmode-android.rules" /etc/udev/rules.d/51-usbmode-android.rules
sudo chmod 644 /etc/udev/rules.d/51-usbmode-android.rules
sudo udevadm control --reload-rules
sudo udevadm trigger

echo "==> Checking prerequisites (adb, pkexec, ip)..."
for cmd in adb pkexec ip; do
  if command -v "$cmd" >/dev/null 2>&1; then
    echo "  [OK] $cmd -> $(command -v "$cmd")"
  else
    echo "  [MISSING] $cmd — install via your distro package manager (e.g. sudo apt install android-tools-adb policykit-1 iproute2)"
  fi
done

echo ""
echo "Linux USB rules installed! Replug your Android phone if it was already connected."
