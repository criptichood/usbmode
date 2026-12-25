GO ?= $(shell which go 2>/dev/null || echo "$(HOME)/.local/opt/go/bin/go")
BIN_DIR := bin
AGENT_EMBED_DIR := internal/agentbin/bin

.PHONY: all agent cli daemon desktop-ui desktop-build clean test

all: agent cli daemon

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

desktop-ui:
	cd apps/desktop && npm run build

desktop-build: daemon
	cd apps/desktop && PATH="$(HOME)/.cargo/bin:$(PATH)" npm run tauri build

test:
	$(GO) test ./...

clean:
	rm -rf $(BIN_DIR) $(AGENT_EMBED_DIR)/usbmode-agent-*
