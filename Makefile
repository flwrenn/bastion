.PHONY: forge-build forge-test forge-deploy forge-deploy-dry chain \
       export-abis export-addresses dev build test lint \
       indexer-build indexer-test indexer-dev \
       frontend-dev frontend-build frontend-lint frontend-test \
       db-up db-down db-logs

# Forge runs from contracts/, so it never sees the root .env on its own.
-include .env
export

# ── Foundry ──────────────────────────────────────────────────
forge-build:
	cd contracts && forge build

forge-test:
	cd contracts && forge test -vvv

forge-deploy:
ifndef ETHERSCAN_API_KEY
	$(error ETHERSCAN_API_KEY is not set — required for contract verification)
endif
	cd contracts && SAVE_DEPLOY=true forge script script/Deploy.s.sol:Deploy \
		--rpc-url sepolia \
		--broadcast \
		--verify \
		--etherscan-api-key $(ETHERSCAN_API_KEY) \
		-vvvv

forge-deploy-dry:
	cd contracts && forge script script/Deploy.s.sol:Deploy \
		--rpc-url sepolia \
		-vvvv

chain:
	anvil

# ── Database ─────────────────────────────────────────────────
db-up:
	docker compose up -d postgres

db-down:
	docker compose down

db-logs:
	docker compose logs -f postgres

# ── Go indexer ───────────────────────────────────────────────
indexer-build:
	cd indexer && go build -o bin/indexer ./cmd/indexer

indexer-test:
	cd indexer && go test ./...

indexer-dev:
	cd indexer && go run ./cmd/indexer

# ── Frontend ─────────────────────────────────────────────────
frontend-dev: export-abis
	cd frontend && pnpm dev

frontend-build: export-abis
	cd frontend && pnpm build

frontend-lint:
	cd frontend && pnpm lint

frontend-test: export-abis
	cd frontend && pnpm test

# ── ABI bridge ───────────────────────────────────────────────
export-abis: forge-build
	./scripts/export-abis.sh

export-addresses:
	./scripts/export-addresses.sh

# ── Full stack ───────────────────────────────────────────────
dev:
	$(MAKE) -j2 indexer-dev frontend-dev

build: forge-build indexer-build frontend-build

test: forge-test indexer-test frontend-test

lint: frontend-lint
