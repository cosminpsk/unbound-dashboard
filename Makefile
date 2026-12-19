BIN     := unbound-dashboard
LDFLAGS := -trimpath -ldflags="-s -w"
DEV_DB  ?= data/dev.db

.PHONY: help build dev check test map install-local deploy-local logs clean

help: ## list targets
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-14s %s\n", $$1, $$2}'

build: ## build for this machine -> bin/
	go build $(LDFLAGS) -o bin/$(BIN) ./cmd/server

dev: build ## run on :8096 against the live Unbound and Pi-hole (needs sudo for the socket and the log)
	@mkdir -p data
	sudo setpriv --reuid=$$(id -u) --regid=unbound --groups pihole ./bin/$(BIN) -addr 127.0.0.1:8096 -db $(DEV_DB)

check: ## vet + format check + JS syntax
	go vet ./...
	@test -z "$$(gofmt -l .)" || (gofmt -l .; exit 1)
	node --check web/static/app.js

test: ## unit tests
	go test ./...

map: ## regenerate web/static/world.json from the Natural Earth countries file
	node tools/worldmap/gen.mjs

install-local: build ## first-time install on THIS machine: user, systemd unit, tailscale serve
	rm -rf /tmp/$(BIN)-install && mkdir -p /tmp/$(BIN)-install
	cp bin/$(BIN) deploy/*.service /tmp/$(BIN)-install/
	sh deploy/install.sh /tmp/$(BIN)-install

deploy-local: build ## rebuild + restart on THIS machine
	sudo install -m 755 bin/$(BIN) /usr/local/bin/$(BIN)
	sudo systemctl restart $(BIN)
	@sleep 1; systemctl is-active $(BIN)

logs: ## follow the service log
	journalctl -u $(BIN) -f

clean:
	rm -rf bin data
