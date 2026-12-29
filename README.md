# Bastion

[![CI](https://github.com/flwrenn/bastion/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/flwrenn/bastion/actions/workflows/ci.yml)

Bastion is an Ethereum smart account that can lend an app a limited key. The key can call one function on one contract until a set time, and the owner can revoke it earlier.

[![The playground after a blocked attack. The message the app signed is split into labelled bytes, beside the line of Solidity that refused it.](docs/playground.png)](https://flwrenn.github.io/bastion/)

**[Open the playground](https://flwrenn.github.io/bastion/)**

The home page is a playground where you attack the account. It runs this repository's compiled contracts in your browser, behind the EntryPoint v0.7 bytecode that is deployed on Sepolia. It needs no wallet, RPC endpoint, or API key.

- **It names the line that stopped you.** A live network reports `AA24 signature error` for almost every one of these attacks. The playground traces the running bytecode back to the line of `SmartAccount.sol` that refused the operation.
- **You can take a check out.** Remove the check that blocked an attack, send the attack again, and see what the check was for.
- **You can write your own.** Change any byte of the message, send it, and copy a link that repeats the attack for someone else.
- **You are also the owner.** Revoke the key, move the clock past its expiry, or hand the account to a new owner. The call that worked a moment ago stops working.

Behind the playground are a Solidity account and factory, and a Go service that indexes EntryPoint events into PostgreSQL and corrects its history when the chain replaces recent blocks. The pages under `/sepolia` drive the deployed contracts with a real wallet.

## Try it

[Open the playground](https://flwrenn.github.io/bastion/), click **Hide a call**, then **Remove this check and try again**.

Or open [an attack someone wrote](https://flwrenn.github.io/bastion/#try=8v3jiwAAAAAAAAAAAAAAAOdPsLH5LNRvc5AcDbye90Ycvgr5AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAE0J3gigAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&without=1). It changes four bytes, and with one check missing it takes the account from its owner.

To run it yourself, you need [Foundry](https://getfoundry.sh/), [Node.js](https://nodejs.org/) 22 (22.13 or later) or 24, [pnpm](https://pnpm.io/) 9.15 or later, and [`jq`](https://jqlang.org/).

```sh
git clone --recurse-submodules https://github.com/flwrenn/bastion.git
cd bastion
(cd frontend && pnpm install)
make frontend-dev   # Compiles the contracts, then serves http://localhost:5173
```

To run the Sepolia pages and the indexer as well, follow [Quick Start](#quick-start).

## How the playground works

`frontend/src/lib/chain/` is an Ethereum chain that lives in the page, built on the [EthereumJS](https://github.com/ethereumjs/ethereumjs-monorepo) EVM.

- **The contracts are the compiled ones.** `make export-abis` copies the creation bytecode of the factory, `Counter`, and `FaucetToken` from the Forge build. The EntryPoint and its `SenderCreator` are the runtime bytecode that `eth_getCode` returns on Sepolia, installed at the same addresses. A test pins their hashes.
- **Every attempt is a signed UserOp.** The page signs it with a key it generated and passes it to `EntryPoint.handleOps`. The contracts decide the outcome, and no outcome is scripted.
- **Lines come from the source map.** While an operation runs, the page records which instructions of `SmartAccount` execute and maps them to lines with the compiler's source map. The last `return` in the validation functions is the line it shows.
- **Removing a check edits the bytecode.** The page replaces the body of that `if` with a jump to its end. The condition still runs, so the page can tell which missing check would have refused a message. Every other byte stays as compiled.
- **A break-in is undone.** When an operation changes the owner, the keys, or the balance, the page shows it and then puts the state back, so one attack cannot spoil the next.
- **A link holds the message, not the result.** It carries the bytes and the missing checks. Whoever opens it runs the attack on their own copy of the contracts.

The local chain has no bundler and no paymaster, and fees are zero. It mines one block for each operation that the EntryPoint accepts.

## Architecture

```text
┌──────────────┐    UserOps    ┌─────────────┐    handleOps   ┌──────────────────┐
│   Frontend   │ ────────────► │   Bundler   │ ─────────────► │    EntryPoint    │
│  (SvelteKit) │               │  (Pimlico)  │                │      (v0.7)      │
└──────┬───────┘               └─────────────┘                └──┬────────────┬──┘
       │                                                         │            │
       │  REST / WebSocket                                       │            │ validateUserOp
       │                                                         │            │ + callData
┌──────▼───────┐         eth_getLogs (EntryPoint logs)           │     ┌──────▼───────┐
│   Indexer    │ ◄───────────────────────────────────────────────┘     │ SmartAccount │
│     (Go)     │                                                       │  (Solidity)  │
└──────────────┘                                                       └──────────────┘
```

**Part 1, smart contracts.** `SmartAccount` is an ERC-4337 account with ECDSA owner validation and scoped session keys. `SmartAccountFactory` deploys it behind ERC-1967 proxies at CREATE2 addresses. `Counter` and `FaucetToken` are demo targets for the account to call.

**Part 2, EVM indexer.** A Go service reads `UserOperationEvent`, `AccountDeployed`, and `UserOperationRevertReason` logs from the EntryPoint v0.7 contract. It stores all three in PostgreSQL. The REST API and the WebSocket feed serve one record per UserOp, with its deployment flag and revert reason joined in when present, and the REST API also serves aggregate stats.

**Shared frontend.** A SvelteKit app, prerendered to static files. `/` is the playground. `/sepolia` connects the wallet, deploys the account, and runs the owner flows, including session-key registration. `/sepolia/session` sends UserOps signed by a session key. `/sepolia/indexer` shows the indexer's live feed and stats.

## Quick Start

Run every service against Sepolia, in under 10 minutes from a clone. The playground needs none of this. See [Try it](#try-it). First install the tools in [Prerequisites](#prerequisites) (Foundry, Node + pnpm, Go, Docker or a local Postgres, and `jq`).

### 0. From a fresh clone

```sh
git submodule update --init --recursive   # forge-std, OZ, account-abstraction, solady
cd frontend && pnpm install && cd ..
```

Skip this step only if the submodules are already populated and `frontend/node_modules/` exists.

### 1. Root env

```sh
cp .env.example .env
```

Fill in the values below. The indexer and the Makefile's `forge-deploy` and `forge-deploy-dry` targets read this file. Make reads it as Make syntax, so do not quote values, add inline `#` comments, or use `$`. As with the indexer, a value in this file wins over the same variable exported in your shell; to override one for a single run, pass it to Make: `make forge-deploy ETHERSCAN_API_KEY=...`.

- `SEPOLIA_RPC_URL` — Alchemy/Infura/QuickNode Sepolia HTTPS endpoint
- `ETHERSCAN_API_KEY` — only required if you plan to redeploy with `make forge-deploy`
- `DEPLOYER_PRIVATE_KEY` — only required if you plan to redeploy
- `DATABASE_URL` — leave as-is if using the bundled `make db-up`
- `RPC_URL` — same Sepolia endpoint as `SEPOLIA_RPC_URL`
- `INDEXER_START_BLOCK` — any recent Sepolia block before the first deployed `UserOperationEvent` you want indexed

### 2. Frontend env

```sh
cp frontend/.env.example frontend/.env
```

Fill in:

- `PUBLIC_PIMLICO_API_KEY` — create one at [pimlico.io](https://pimlico.io); the free tier covers the demo
- `PUBLIC_INDEXER_URL` — leave as `http://localhost:3001`
- `PUBLIC_FACTORY_ADDRESS`, `PUBLIC_COUNTER_ADDRESS`, `PUBLIC_FAUCET_TOKEN_ADDRESS` — **optional**. The frontend falls back to the committed Sepolia addresses in `frontend/src/lib/contracts/addresses.ts`, so you only need to set these to override (e.g. after your own redeploy). After a redeploy, `make export-addresses` regenerates `addresses.ts` from `contracts/deployments/11155111.json`.

### 3. Build, then run

```sh
make db-up          # Postgres via docker compose
make dev            # Compiles contracts, exports ABIs, then starts indexer + frontend
```

- Playground: http://localhost:5173
- Sepolia pages: http://localhost:5173/sepolia
- Indexer API: http://localhost:3001

Running a fresh deployment is **not** required — the Sepolia addresses in the status table below are live and verified. If you do want to redeploy, `make forge-deploy` handles build, broadcast, and Etherscan verification in one step (requires `ETHERSCAN_API_KEY` and `DEPLOYER_PRIVATE_KEY`).

## Directory Structure

```text
bastion/
├── contracts/            # Foundry project
│   ├── src/              # SmartAccount, SmartAccountFactory, Counter, FaucetToken
│   ├── test/             # Foundry tests (*.t.sol)
│   ├── script/           # Deploy.s.sol: factory (deploys the SmartAccount implementation), Counter, FaucetToken. Counter.s.sol: Counter only
│   ├── deployments/      # Deployed addresses by chain ID (11155111.json for Sepolia)
│   └── lib/              # Git submodules: forge-std, OpenZeppelin, account-abstraction, solady
├── indexer/              # Go module for the EntryPoint event indexer
│   ├── cmd/indexer/      # main.go: config, migrations, HTTP server, indexing loop
│   └── internal/         # api/, db/ (with SQL migrations), indexer/, numconv/
├── frontend/             # SvelteKit 2 app shared by both parts
│   └── src/
│       ├── routes/       # Pages: / (playground), /sepolia (owner flows), /sepolia/session, /sepolia/indexer
│       └── lib/          # chain/ (in-browser chain), playground/ (home page), wallet and account state, UserOp helpers, indexer feed client, components, ABIs and bytecode (generated, git-ignored), addresses.ts
├── docs/                 # Images for this README
├── scripts/              # export-abis.sh (ABIs, bytecode, source map), export-addresses.sh
├── .github/workflows/    # CI and repository automation
├── docker-compose.yml    # Local Postgres for make db-up
└── Makefile              # Targets for all three components
```

## Prerequisites

- [Foundry](https://getfoundry.sh/) (forge, cast, anvil)
- [Node.js](https://nodejs.org/) 22 (22.13 or later) or 24 (CI uses 24) and [pnpm](https://pnpm.io/) 9.15 or later. `pnpm install --frozen-lockfile` is tested with pnpm 9.15, 10, 11 and 12. CI uses 9.15.2.
- [Go](https://go.dev/) 1.25+
- [Docker](https://docs.docker.com/get-docker/) + Compose v2 — required for `make db-up`; alternatively, use a host-level [PostgreSQL](https://www.postgresql.org/) 15+ and set `DATABASE_URL` yourself
- [`jq`](https://jqlang.org/) — used by `make export-abis` and `make export-addresses` to parse Forge JSON, so `make build` and `make dev` need it. Install with `brew install jq` (macOS) or `apt install jq` (Debian/Ubuntu). The scripts fail fast with an install hint if it is missing.

## Setup

Per-component details. See [Quick Start](#quick-start) for the condensed zero-to-running flow.

### Contracts

```sh
cd contracts
forge build       # Compile
forge test -vvv   # Run tests
```

### Frontend

The frontend imports contract ABIs and bytecode that are generated, not committed. Generate them from the repo root before the first `pnpm dev`, `pnpm build` or `pnpm check`:

```sh
make export-abis  # Compile contracts, write frontend/src/lib/contracts/*.ts
cd frontend
pnpm install
pnpm dev          # Dev server on http://localhost:5173
```

`make frontend-dev` and `make frontend-build` export the ABIs for you.

`make frontend-build` writes a static site to `frontend/build/`, which any static host can serve. These variables apply at build time:

- `BASE_PATH`: the path the site is served under, such as `/bastion`. Leave it unset for a domain root.
- `SITE_ORIGIN`: the origin of the site, such as `https://example.com`. Set it to give shared links a preview image.
- `PUBLIC_PIMLICO_API_KEY` and `PUBLIC_INDEXER_URL`: only the pages under `/sepolia` use them. Every visitor can read both, so restrict the Pimlico key to your domain.

[`pages.yml`](.github/workflows/pages.yml) publishes `main` to [GitHub Pages](https://flwrenn.github.io/bastion/). That build has no Pimlico key and no indexer, so its `/sepolia` pages can connect a wallet and read accounts, but cannot send an operation or show the feed.

### Indexer

```sh
cd indexer
go build ./cmd/indexer
go run ./cmd/indexer   # Starts on http://localhost:3001
```

Required env vars:

- `DATABASE_URL` — PostgreSQL DSN
- `RPC_URL` — chain JSON-RPC endpoint
- `INDEXER_START_BLOCK` — required on first run (no cursor) to define historical backfill start block. Keep it set on later runs: the rewind window is clamped to it, and without it a rewind can reach below the original start block

Optional indexer env vars:

- `WS_RPC_URL` — WebSocket RPC endpoint for `eth_subscribe` new-head triggers (falls back to poll-only when unset)
- `ENTRYPOINT` — override EntryPoint address (default: canonical v0.7)
- `INDEXER_BATCH_SIZE` — max block span per `eth_getLogs` batch (default `500`). When a provider refuses a span, the indexer halves it until the call goes through, and gives up on the pass if it refuses a single block. Free plans can allow as few as 10 blocks; set that number here to skip the refused calls
- `INDEXER_CONFIRMATIONS` — confirmation lag before indexing (default `3`)
- `INDEXER_REORG_WINDOW` — blocks below the cursor rescanned whenever the safe head has moved past it (default = confirmations)
- `INDEXER_POLL_INTERVAL` — polling interval (default `4s`)
- `INDEXER_REQUEST_TIMEOUT` — per-RPC request timeout (default `15s`). With `WS_RPC_URL` set, it is also the time between pings on the new-head subscription and the time allowed for each reply; a peer that stops answering is dropped and reconnected
- `INDEXER_RPC_CONCURRENCY` — max concurrent RPC calls for tx/block enrichment (default `8`)
- `INDEXER_RPC_RESPONSE_MAX_BYTES` — max RPC response size before adaptive range splitting (default `8388608`)
- `INDEXER_RPC_MAX_RETRIES` — total attempts per RPC call including the initial request (default `5`, max `20`). Every failure is retried except an answer that would not change: an HTTP `4xx` other than `429`, a JSON-RPC error other than a rate limit, or a response over the size limit. Those end the pass, unless a narrower `eth_getLogs` span can help (see `INDEXER_BATCH_SIZE`). The next poll picks up from the saved cursor
- `INDEXER_RPC_RETRY_BASE_DELAY` — initial backoff delay between retries (default `500ms`)
- `INDEXER_RPC_RETRY_MAX_DELAY` — maximum backoff delay cap (default `30s`)
- `INDEXER_ENABLE_TX_ENRICHMENT` — toggle tx input decoding for `target`/`calldata` enrichment (default `true`). A UserOp whose transaction input does not decode is still indexed, without `target`/`calldata`. So is one whose `execute` call sends ETH, because the row has no field for the amount.
- `INDEXER_ALLOW_CURSOR_TRIM` — allow destructive trim when cursor is ahead of safe head (default `false`)

#### Indexer API

The indexer listens on `PORT` (default `3001`).

| Endpoint | Response |
| --- | --- |
| `GET /api/operations` | `{"data": [...], "total": n, "limit": n, "offset": n}`, newest first. |
| `GET /api/operations/{userOpHash}` | One operation, or `404`. |
| `GET /api/stats` | Totals and rates for all indexed operations. |
| `GET /ws` | WebSocket live feed. |
| `GET /readyz` | `200` when the database answers, `503` otherwise. |

`GET /api/operations` takes these query parameters:

- `limit`: page size. The default is `20`, and values above `100` become `100`.
- `offset`: rows to skip. Values above `10000` return `400`.
- `sender`: a `0x`-prefixed 20-byte address that filters the results.

`total` counts every row that matches the filter, on every page. A page past the last row returns `data: []` with the real `total`. The response echoes the `limit` and `offset` that the server applied.

The WebSocket feed sends one JSON text message per operation, in the same shape as a `data` item. When a client falls too far behind (more than 1024 queued messages), the server drops that client's queued messages and sends `{"type":"resync"}` instead. It sends the same message after a rescan that dropped or changed stored operations, as a reorg does. On `resync`, refetch the latest page through `GET /api/operations` and replace what you show with it. Deduplicate by `userOpHash` only between resyncs. A client that stops reading is disconnected when a write to it times out after 5 seconds.

### Makefile (all components)

```sh
make build    # Build contracts, export ABIs, build indexer + frontend
make test     # Run all test suites
make lint     # Prettier + ESLint on the frontend
```

`make build` and `make lint` need `frontend/node_modules`, so run `pnpm install` in `frontend/` first.

## Contracts

| Contract | Description | Status |
|----------|-------------|--------|
| `SmartAccount` | ERC-4337 account. ECDSA owner validation, scoped session keys (`registerSessionKey`, `revokeSessionKey`), `execute` and `executeBatch`, and `transferOwnership`, which also revokes every session key. Receives ERC-1155 tokens and ERC-721 tokens sent with `safeTransferFrom`. Uses `Initializable` because it runs behind a proxy. | Implemented |
| `SmartAccountFactory` | Deploys `SmartAccount` behind ERC-1967 proxies with CREATE2. `createAccount(owner, salt)` deploys the account or returns the existing one. `getAddress(owner, salt)` computes the address without deploying. | Implemented |
| `Counter` | Demo target with one counter per caller. `increment()`, `setNumber(uint256)`, and `getCount(address)`. | Implemented |
| `FaucetToken` | ERC-20 with symbol `BFT`. `claim()` mints 100 BFT to the caller, at most once per hour per address. | Implemented |

**EntryPoint v0.7 (external, canonical):** [`0x0000000071727De22E5E9d8BAf0edAc6f37da032`](https://sepolia.etherscan.io/address/0x0000000071727De22E5E9d8BAf0edAc6f37da032)

### Deployed on Sepolia

All four project contracts are deployed and verified on Sepolia. Addresses are committed in [`contracts/deployments/11155111.json`](contracts/deployments/11155111.json) and mirrored to [`frontend/src/lib/contracts/addresses.ts`](frontend/src/lib/contracts/addresses.ts), which the frontend imports as its default — no `PUBLIC_*_ADDRESS` env vars required unless you want to override. After a redeploy, run `make export-addresses` to regenerate `addresses.ts` from the deployments JSON.

| Contract | Address | Etherscan |
|----------|---------|-----------|
| `SmartAccountFactory` | `0x903794183FB881FC78dCA8c9CEB63EC7F10BD5Fd` | [View](https://sepolia.etherscan.io/address/0x903794183FB881FC78dCA8c9CEB63EC7F10BD5Fd#code) |
| `SmartAccount` (implementation) | `0x436365cBED02eFBf3F7adb3Da35FbA8098A94a52` | [View](https://sepolia.etherscan.io/address/0x436365cBED02eFBf3F7adb3Da35FbA8098A94a52#code) |
| `Counter` | `0x1bFe2EE14a1AFac835bB4C3Dc61d8f3520335e94` | [View](https://sepolia.etherscan.io/address/0x1bFe2EE14a1AFac835bB4C3Dc61d8f3520335e94#code) |
| `FaucetToken` (`BFT`) | `0x7EFb41d61f894e787405c5D7E114dB86542adafF` | [View](https://sepolia.etherscan.io/address/0x7EFb41d61f894e787405c5D7E114dB86542adafF#code) |

> The `SmartAccount` entry is the implementation contract behind every proxy the factory deploys; per-user accounts are deterministic CREATE2 addresses derived from `(owner, salt)` and are counterfactual until first UserOp.

> **The live deployment is older than the contracts in this repository.** It was deployed on 2026-04-17 from commit `2a50a8f`. That implementation has no `transferOwnership`, so its accounts cannot rotate their owner. It lets a session key make the account pay fees, and whoever submits the UserOp collects them, so **any session key can take all the ETH its account holds, whatever its scope**. Keep no ETH in these accounts; the walkthrough needs none. It also accepts session-key UserOps whose target word has dirty upper bytes; those ops pass validation and then revert in `execute`. It cannot receive ERC-1155 tokens or ERC-721 tokens sent with `safeTransferFrom`. Proxies cannot be upgraded, so accounts created from this factory keep that behavior. The fixes reach only accounts created from a new deployment.

## Demo Walkthrough

This walkthrough runs every flow on the `/sepolia` pages. Finish [Quick Start](#quick-start) first. The Pimlico paymaster sponsors every UserOp, so the connected wallet needs no Sepolia ETH.

### Prerequisites

- A browser wallet extension, such as MetaMask or Rabby. The account needs no funds.
- A Pimlico API key in `PUBLIC_PIMLICO_API_KEY`, on a plan that sponsors Sepolia UserOps.
- The indexer, the frontend, and Postgres running locally. Quick Start covers this.

### Steps

After each step's title, bold text is text shown in the UI, without any trailing colon. The steps assume a wallet that has not run the demo before. Each owner-signed step opens a wallet signature request for the UserOp hash (`personal_sign`), not a transaction.

1. **Connect the wallet.** Open `http://localhost:5173/sepolia` and click your wallet under **Connect a wallet to start**. The page lists every installed extension that supports [EIP-6963](https://eips.ethereum.org/EIPS/eip-6963). If none does, it offers `window.ethereum` as **Browser wallet**. If the wallet is on another network, the app asks it to switch to Sepolia with `wallet_switchEthereumChain`, or to add Sepolia with `wallet_addEthereumChain`. Approve the request. Under **Wallet**, **Extension** names the wallet, **Address** shows your wallet address, and **Network** shows `Sepolia`. To use another account in the same extension, click **Change account**. To use another extension, click **Disconnect** first.

2. **Read the counterfactual address.** Under **Smart Account**, the card shows **Account Address**, which the app gets from `SmartAccountFactory.getAddress(owner, 0)`. **Status** reads **Not deployed** because `eth_getCode` returns `0x` for that address. The address is known before any code exists there. The **Interact** and **Session Keys** sections appear only after deployment. The salt is always `0`, so each wallet has one account. If this wallet has deployed it before, **Status** already reads **Deployed** and there is no **Deploy Account** button: skip to step 4.

3. **Deploy the account.** Click **Deploy Account** and sign. The app sends a sponsored UserOp whose call is an empty `execute` to the account itself. Because the account has no code yet, the UserOp also carries the factory address and the `createAccount(owner, 0)` calldata. The EntryPoint deploys the proxy before it validates the UserOp, all in one transaction. A **UserOp Hash** row links to Jiffyscan. After the receipt, the app checks `eth_getCode` again and **Status** changes to **Deployed**.

4. **Increment the counter.** In the **Counter** card, click **Increment** and sign. The UserOp calls `SmartAccount.execute(counter, 0, data)` with `data` set to `Counter.increment()`. After the receipt, **Count** reloads from `Counter.getCount(account)`, and **UserOp** (Jiffyscan) and **Tx** (Etherscan) links appear. The indexer records the UserOp once its block is `INDEXER_CONFIRMATIONS` blocks deep (default `3`).

5. **Claim tokens.** In the **Faucet Token** card, click **Claim Tokens** and sign. The UserOp calls `FaucetToken.claim()` through `execute` in the same way. **Balance** shows the smart account's `BFT` balance, which grows by 100. `FaucetToken` allows one claim per address per hour, so a claim within an hour of the account's last claim reverts with `ClaimCooldown` and the card shows an error. A returning wallet that claimed in the last hour can skip this step.

6. **Create a session key.** In the **Register Session Key** card, click **Generate**. The browser creates a new key pair in page memory and fills **Key Address**. The private key appears under **Private key (save for session key demo)** with a **Copy** button. The app keeps it only in page memory and never persists it. Set the rest of the form:

   - **Target Contract**: `Counter`
   - **Allowed Function**: `increment()`
   - **Valid for (minutes)**: keep `60`, or enter a whole number from 1 to 10080 (7 days)

   The key's `validAfter` is the moment you click **Register Key**, and `validUntil` is that moment plus the minutes you entered. Use `Counter` with `increment()` for this walkthrough. A key for `transfer(address,uint256)` registers, but `/sepolia/session` runs only `increment()` and `claim()`. A key for `claim()` runs, but step 5 started the account's one-hour cooldown, so the claim fails until the hour passes.

7. **Register the key.** Click **Register Key** and sign. The UserOp's `callData` is `registerSessionKey(key, target, selector, validAfter, validUntil)` itself, not an `execute` call. The EntryPoint calls the function directly, so `onlyOwnerOrEntryPoint` passes. An `execute` call from the account to itself would revert, because the inner call's `msg.sender` is the account. The contract emits `SessionKeyAdded`, and the key appears under **Registered Keys** with the status **Active**. Click **Copy private key** if you have not copied it yet. The list exists only in page memory, so reloading the tab loses the list and the private key.

8. **Load the key on `/sepolia/session`.** Open `http://localhost:5173/sepolia/session` in a new tab. This page does not use the wallet. Fill in the form:

   - **SmartAccount Address**: the account address. To copy it, click **Copy address** under **Smart Account** on `/sepolia`.
   - **Session Key Private Key**: the private key from step 6.

   Click **Load Session Key**. The page derives the key's address from the private key and reads `sessionKeys(keyAddress)` and `owner()` from the account. The **Session Key Permissions** card shows **Allowed Target**, **Allowed Function**, **Valid From**, **Valid Until**, and **Status** reads **Active**. If the account has no entry for the key, the page shows `No session key registered for this address on the SmartAccount`.

9. **Execute with the session key.** Click **Execute increment()**. The page signs the UserOp with the session key, so the wallet shows no request, and Pimlico sponsors it. The call is `execute(counter, 0, 0xd09de08a)`. During `validateUserOp`, the account recovers the signer and passes it to `_validateSessionKey`, which looks up the key and checks that the outer call is `execute`, the target is the allowed target, the value is 0, the `bytes` argument uses the standard `0x60` offset and a valid length, and the inner selector is the allowed selector. It returns `validAfter` and `validUntil` in the validation data, and the EntryPoint rejects the UserOp outside that window. **UserOp** and **Tx** links appear when the UserOp lands.

10. **Revoke the key.** Go back to the first tab. Under **Registered Keys**, click **Revoke** and sign. The UserOp calls `revokeSessionKey(key)` directly. The contract deletes the entry and emits `SessionKeyRevoked`, and the status changes to **Revoked**. On `/sepolia/session`, click **Load Session Key** again. The page now shows `No session key registered for this address on the SmartAccount`. A UserOp signed by the revoked key fails validation, because `_validateSessionKey` returns `SIG_VALIDATION_FAILED` for a signer with no entry.

11. **Watch the indexer.** Open `http://localhost:5173/sepolia/indexer`. To watch your own UserOps arrive, open it in another tab before step 3. The status next to **Indexer Live Feed** reads **Live** while the WebSocket is open. It reads **Polling (REST)** while the page falls back to polling the REST API every 5 seconds. On open, the table loads the 50 newest UserOps the indexer has stored. It then adds each new UserOp from the feed at the top and keeps at most 200. On a busy EntryPoint, UserOps from earlier steps can already be outside those 50. To list them, call `GET /api/operations?sender=<account address>&limit=100` on the indexer. The default page size is 20 and the maximum is 100. Use `offset` for older pages. Your UserOps show your account in **Sender** and Pimlico's paymaster with a **Sponsored** badge. The step 3 UserOp also has a **Deployed** badge. Each row links the sender, block, and transaction to Etherscan. The stats tiles (**Total UserOps**, **Success Rate**, **Sponsored**, **Accounts Deployed**, and **Unique Senders**) refresh every 30 seconds and count every UserOp the indexer has stored. The indexer stores every UserOp that the shared Sepolia EntryPoint emits, not only yours. With no saved cursor it starts at `INDEXER_START_BLOCK`. Otherwise it resumes from the cursor. **Sponsored** is the share of those UserOps that named a paymaster, so it can be below 100%.

12. **(Optional) Observe reorg resilience.** Kill the indexer mid-demo (`Ctrl-C` on `make indexer-dev` / `make dev`) and restart it. On boot it resumes from the persisted cursor. Once the safe head passes the cursor, it rewinds `INDEXER_REORG_WINDOW` blocks to re-index anything that might have reorged in that window. The feed catches back up without double-counting: `ReplaceEventsFromBlock` deletes every row from the start of the rewind upward, inserts the re-scanned blocks, and moves the cursor in one transaction, and the live feed only receives operations that transaction newly stored. When it dropped or moved some, the feed is told to reload its rows.

## Architecture Decisions

- **A chain in the page, not a hosted demo.** The playground could have sent its operations to Sepolia through a sponsored bundler. A visitor would need a wallet, or the site would spend from a public API key. Each operation would wait for a 12-second block, and a refusal would carry only the EntryPoint's error string. The local chain answers in milliseconds, spends nothing, and lets the page trace each instruction. The cost is the download of the EVM and the contracts, which starts after the first paint.
- **Pimlico as bundler and paymaster.** One Pimlico URL serves both ERC-4337 v0.7 bundling and Sepolia gas sponsorship, and `permissionless.js` ships a Pimlico client (`createPimlicoClient`). Sponsorship goes through the ERC-7677 methods `pm_getPaymasterStubData` and `pm_getPaymasterData`, and gas prices come from `pimlico_getUserOperationGasPrice`. Running our own bundler would add a service to operate without showing anything new.
- **Sepolia as the target chain.** Sepolia has the canonical v0.7 EntryPoint at `0x0000000071727De22E5E9d8BAf0edAc6f37da032`, Pimlico bundles and sponsors on it, and Etherscan verifies contracts on it.
- **CREATE2 factory for SmartAccount deployment.** Counterfactual addresses let the UI show an account before it exists on-chain. The first UserOp carries the factory call, and the EntryPoint deploys the proxy in the same transaction. Deployment and a first action can share one signature. The demo keeps deployment as a separate step, an empty `execute`, so you can watch it happen.
- **Session-key scope is stored and enforced by the account.** Each account stores its own session keys, which `sessionKeys(key)` reads. `_validateSessionKey` checks the target, the 4-byte selector, and a zero ETH value against that record. It returns `validAfter` and `validUntil` in the validation data, and the EntryPoint enforces that window. Registering a key grants session-key permissions only on the registering account, and only within the scope that account recorded.
- **A session key never spends the account's ETH on fees.** Anyone can submit a bundle to the EntryPoint and collect its fees. A key that could make the account pay would only need to sign its one allowed call at a huge gas price and submit it itself. So the account refuses a session-key UserOp unless a paymaster covers the fee or the fee is zero. The check reads the paymaster's address, because the EntryPoint accepts paymaster data that names `address(0)` and then charges the account. A spending cap per key would also let keys work without a paymaster, but it needs a storage write in every validation, and the Sepolia pages sponsor every UserOp anyway.
- **Ownership transfer revokes session keys in O(1).** Session keys are stored under an owner epoch, a counter packed into the owner's storage slot. `transferOwnership` increments it, so keys registered under any earlier owner can no longer be read. Clearing an on-chain key list instead would cost about 17.5k gas per key, and an attacker holding the old owner key could register keys until rotation no longer fits in a transaction.
- **Session keys are single-call only.** `_validateSessionKey` requires the outer call to be `execute`, not `executeBatch`. Scoping a batch would mean decoding and checking every inner call during validation, which costs verification gas and adds parsing code to the most sensitive function in the account. With one call, the check reads fixed offsets in `callData`.
- **In-memory session-key list in the frontend.** The session-key mapping is not enumerable. Making it enumerable would add storage writes and gas to every register and revoke. The app lists only the keys registered in the current page session. The `SessionKeyAdded` and `SessionKeyRevoked` events, together with `OwnershipTransferred` (which revokes every key), are the auditable record, and a production UI would index them the way Part 2 indexes EntryPoint events.
- **Go `net/http` stdlib for the indexer.** No web framework and no ORM. Routes use method patterns on `http.ServeMux`, such as `GET /api/operations`. The module has three direct dependencies: `pgx` for Postgres, `coder/websocket` for the live feed, and `godotenv` for `.env` loading.
- **PostgreSQL, not SQLite.** We need atomic reorg handling in a single transaction (`ReplaceEventsFromBlock` deletes all rows at or above `fromBlock`, inserts the re-scanned range, and updates the cursor as one unit). PG also gives real concurrency so the API and the indexer loop can share the DB without locking contention.
- **Polling + WebSocket hybrid for event ingestion.** `eth_getLogs` polling is the authoritative range scanner and the only path that handles reorgs. `eth_subscribe` over `WS_RPC_URL` is only a trigger. A `newHeads` event wakes the loop at once instead of letting it wait for the next `INDEXER_POLL_INTERVAL` tick. If the subscription drops, polling continues unchanged and the subscription reconnects after a fixed 2-second delay.
- **REST for history, WebSocket for live.** REST is paginated and easy to test. The frontend loads the latest 50 UserOps over REST, then adds new ones from the WebSocket feed. If the WebSocket closes, the frontend polls REST every 5 seconds and keeps trying to reconnect.
- **Reorg strategy: confirmation lag + rewind window.** Only index blocks at `safeHead = latest − INDEXER_CONFIRMATIONS`. When the safe head has moved past the cursor, a loop rewinds `INDEXER_REORG_WINDOW` blocks from the cursor (never below `INDEXER_START_BLOCK`), so any range that reorged within the window is re-indexed. The rewound blocks commit in the same transaction as the first new block: one delete of every row from the rewind start upward, the inserts, and the cursor update. Readers never observe a partial state, no row ever sits above the cursor, and the cursor only moves back when trimming rows above a lower safe head. Two checks fail a pass that a reorg lands in: a block with events whose hash isn't cached yet is fetched by number and must match the logs' block hash, and an operation logged twice in one commit is rejected. Both narrow the race rather than close it (see Limitations). Timestamps are cached by block hash, so a reorged block never reuses the orphan's timestamp.

## Limitations & Trade-offs

- **No upgrade path.** Accounts sit behind ERC1967 proxies, but no UUPS upgrade authorization is exposed — the implementation address is fixed at deploy time. A bug in the implementation cannot be patched for existing accounts.
- **No recovery mechanism.** `transferOwnership` requires the current owner's authorization, so a lost owner key still bricks the account. There is no social recovery or guardian scheme.
- **Rotation revokes session keys, not past actions.** `transferOwnership` replaces the owner and revokes every registered session key, so it rotates out a compromised-but-not-lost key along with any keys that key planted. Rotation does not undo calls the old key already made through `execute`. ERC-20 approvals, NFT operator grants and roles the account gave to other addresses stay in force, and the new owner must revoke them one by one. Until the transfer executes, the old key and its session keys keep their authority. The EntryPoint validates every op in a bundle before executing any, so an op signed by the old key or a planted session key still runs if it is bundled after the transfer. Accounts on the [live Sepolia deployment](#deployed-on-sepolia) have no `transferOwnership`.
- **Session keys need a sponsor for any fee, and can pick any sponsor.** The account refuses a session-key UserOp whose fees it would pay itself, but the key chooses the paymaster. If the account has approved tokens to a paymaster that charges in tokens, a key can spend that approval on inflated gas. Accounts on the [live Sepolia deployment](#deployed-on-sepolia) lack this check, so a key there can take the account's ETH.
- **A revoked key can still act in the bundle that revokes it.** The EntryPoint validates every op in a bundle before executing any, so an op the key signed still runs if it is bundled after `revokeSessionKey`. It stays within the key's scope, and the next bundle refuses the key.
- **Selector-level scoping only.** Session key scope stops at the 4-byte selector — there are no argument-level constraints. A key scoped to `transfer(address,uint256)` on a token can send the full balance to any address.
- **Session keys are single-call only.** The account validates that the outer call is `execute`, not `executeBatch`. Lifting this would require scoping every inner call individually during `validateUserOp`.
- **Session-key list is not enumerable on-chain.** Registered keys are stored in a non-iterable mapping; the UI tracks the set in memory and relies on `SessionKeyAdded` / `SessionKeyRevoked` events as the source of truth. A production UI would index these, and must treat `OwnershipTransferred` as revoking every key.
- **Reorgs deeper than confirmations + rewind window.** The indexer only rescans `INDEXER_REORG_WINDOW` blocks below its cursor, so it cannot see a deeper fork: an operation dropped there stays in the database. An operation the fork re-includes in a block the indexer still scans (at or above the cursor minus the window) is handled. EntryPoint consumes the nonce, so a `userOpHash` appears at most once on a canonical chain, and the fork reaches at least as deep as the stored inclusion: the commit rescans from that block (never below `INDEXER_START_BLOCK`), and the newer inclusion replaces every stored row of that operation. A re-inclusion below that point is missed like a drop. Detecting deep forks would need stored block hashes per indexed block.
- **Reorgs during a scan.** A reorg that lands between the indexer's RPC calls can still commit an orphan's events. The hash check skips blocks already cached and can't see a block replaced after its header is read, and the duplicate check only catches an operation the fork re-includes in the same commit. The orphan stays if the indexer moves past the rewind window before it sees the fork. The same race can cost canonical rows. If the fork changes again while a commit rescans from a re-included operation's stored block, the commit can read part of the range from each fork and drop rows it never saw. And an orphan that re-includes an operation stored below `INDEXER_START_BLOCK` (after the start block was raised) deletes that row, which no rescan reaches. A rescan from a stored block also commits in one transaction however far back the block is, and a chain of such re-inclusions re-reads the range once per step.
- **Single EntryPoint on a single chain.** The indexer is configured for one `ENTRYPOINT` on one `RPC_URL`. Scaling to multiple contracts or chains would need a worker-per-chain model sharing the Postgres instance — orthogonal to the rest of the design, but not implemented.
- **No browser tests.** Vitest covers the in-browser chain, every attack, random messages, and how the page reads them (`make frontend-test`). No automated test drives the pages. The Sepolia pages rely on the manual [Demo Walkthrough](#demo-walkthrough).

## Running Tests

```sh
make test           # the three suites below
make forge-test     # contracts
make indexer-test   # indexer
make frontend-test  # the compiled contracts in the in-browser chain
```

The indexer's Postgres integration tests, which include the reorg tests, skip unless `TEST_DATABASE_URL` is set. Each test creates its own schema and drops it afterwards, so the development database is safe to use:

```sh
make db-up
TEST_DATABASE_URL='postgres://bastion:bastion@localhost:54322/bastion?sslmode=disable' make indexer-test
```

The indexer's ABI decoders have fuzz targets. `go test` replays their seed corpus in `indexer/internal/indexer/testdata/fuzz`, which holds calldata and logs captured from the real EntryPoint v0.7 and every input that once crashed the indexer. To fuzz one target, run this from `indexer/`:

```sh
go test -run '^$' -fuzz '^FuzzDecodeHandleOpsInput$' -fuzztime 10m ./internal/indexer/
```

CI runs the contract tests, the indexer tests against Postgres, and the frontend lint, type check, tests, and build on every pull request. It fails if any Go test is skipped.
