GO ?= $(shell which go 2>/dev/null || echo "$(HOME)/.local/opt/go/bin/go")
BIN_DIR := bin
AGENT_EMBED_DIR := internal/agentbin/bin

.PHONY: all agent cli daemon mirror-helper tun-helper desktop-ui desktop-build install-macos clean test

all: agent cli daemon mirror-helper tun-helper

agent:
	@mkdir -p $(AGENT_EMBED_DIR)
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 $(GO) build -trimpath -ldflags="-s -w" -o $(AGENT_EMBED_DIR)/usbmode-agent-arm64 ./cmd/usbmode-agent
	CGO_ENABLED=0 GOOS=linux GOARCH=arm GOARM=7 $(GO) build -trimpath -ldflags="-s -w" -o $(AGENT_EMBED_DIR)/usbmode-agent-armv7 ./cmd/usbmode-agent
	@ls -lh $(AGENT_EMBED_DIR)/usbmode-agent-*

cli: agent
	@mkdir -p $(BIN_DIR)
	$(GO) build -trimpath -o $(BIN_DIR)/usbmode ./cmd/usbmode-cli
	@ls -lh $(BIN_DIR)/usbmode

daemon: agent
	@mkdir -p $(BIN_DIR)
	$(GO) build -trimpath -o $(BIN_DIR)/usbmode-daemon ./cmd/usbmode-daemon
	@ls -lh $(BIN_DIR)/usbmode-daemon

mirror-helper:
	@mkdir -p $(BIN_DIR)
	$(GO) build -trimpath -o $(BIN_DIR)/usbmode-mirror-helper ./cmd/usbmode-mirror-helper
	@ls -lh $(BIN_DIR)/usbmode-mirror-helper

tun-helper:
	@mkdir -p $(BIN_DIR)
	$(GO) build -trimpath -o $(BIN_DIR)/usbmode-tun-helper ./cmd/usbmode-tun-helper
	@ls -lh $(BIN_DIR)/usbmode-tun-helper

desktop-ui:
	cd apps/desktop && npm run build

desktop-build: all
	cd apps/desktop && PATH="$(HOME)/.cargo/bin:$(PATH)" npm run tauri build

install-macos: desktop-build
	@pkill -x "usbmode-desktop" 2>/dev/null || true
	@pkill -x "usbmode-daemon" 2>/dev/null || true
	@pkill -x "usbmode-mirror-helper" 2>/dev/null || true
	@pkill -x "usbmode-tun-helper" 2>/dev/null || true
	@sleep 0.5
	@rm -rf /Applications/USBMode.app
	@cp -R apps/desktop/src-tauri/target/release/bundle/macos/USBMode.app /Applications/USBMode.app
	@echo "Installed /Applications/USBMode.app (in sync with DMG bundle)."

test:
	$(GO) vet ./...
	$(GO) test -race ./...
	cd apps/desktop && npm run typecheck && npm test

clean:
	rm -rf $(BIN_DIR) $(AGENT_EMBED_DIR)/usbmode-agent-*
