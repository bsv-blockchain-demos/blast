# BLAST

A browser-based load tester for BSV Arcade. BLAST builds a setup transaction, spends its outputs in configurable batches, and displays broadcast activity alongside live transaction status updates.

[Open BLAST](https://bsv-blockchain-demos.github.io/blast/)

## What it does

- Generates or imports a private key in Wallet Import Format (WIF).
- Looks up spendable outputs through WhatsOnChain and supports funding through a connected BSV wallet.
- Creates a setup transaction with a configurable number of outputs.
- Signs transactions in a Web Worker and submits batches to Arcade.
- Displays broadcast counts, errors, observed transaction rates and server-sent status events.
- Saves setup progress locally and exports transaction IDs as a text file.

## Run locally

Use Node.js 22.12 or later and npm. The locked Vite version requires Node.js `^20.19.0 || >=22.12.0`.

```sh
git clone https://github.com/bsv-blockchain-demos/blast.git
cd blast
npm ci
npm run dev
```

Open the local URL printed by Vite, normally `http://localhost:5173`.

To build and preview the production bundle:

```sh
npm run build
npm run preview -- --base=/blast/
```

The build is written to `dist/` and uses the `/blast/` base path. The preview command must specify the same base path; open `http://localhost:4173/blast/`, or the URL printed by Vite. The GitHub Actions workflow deploys `main` to GitHub Pages; adjust `base` in [vite.config.js](vite.config.js) when hosting at a different path.

## Run a load test

BLAST defaults to mainnet and broadcasts real transactions. Each load-test transaction spends an entire setup output as its transaction fee. Use a dedicated key funded only for the intended test.

1. Set **Host URL** and **Network** for your target environment. The network selector changes address derivation and WhatsOnChain lookups; configure the Arcade host and funding wallet for the same network.
2. Generate a key or import a WIF key, then fund the displayed address. **Fund via Wallet** requires a compatible wallet accessible through `WalletClient`.
3. Select **Fetch UTXOs** to retrieve the address's spendable outputs.
4. Set **Output Count** and **Sats Per Output**, then select **Build & Broadcast**. Allow funds for the setup transaction fee as well as the output values.
5. Set **Target TPS** and **Batch Size**, then start the test. Follow broadcast activity and the separate SSE status stream.
6. Stop the test when needed or let it finish when the setup outputs are exhausted. Export transaction IDs for further inspection.

At the default settings, 100 setup outputs at 24 satoshis each allocate 2,400 satoshis to load-test fees, in addition to the setup transaction fee.

## Arcade connection

The default host is `https://arcade-v2-us-1.bsvblockchain.tech`. The target service must permit requests from the browser and expose these interfaces:

| Interface | Purpose |
| --- | --- |
| `POST /tx` | Submit the setup transaction in Extended Format. |
| `POST /txs` | Submit concatenated Extended Format transactions as a batch. |
| `GET /events?callbackToken=...` | Receive transaction status events. |

Broadcast requests include `X-CallbackToken` to associate them with the status stream. If **API Key** is set, `POST /tx` and `POST /txs` also send `Authorization: Bearer <key>`. The status stream uses `EventSource`, which cannot send custom headers, so `GET /events` is not authenticated by the key. Configuration is entered in the interface; no environment file is required.

## Operational notes

- The WIF private key and API key are stored unencrypted in browser `localStorage`. Setup progress is also stored locally; the callback token is stored in `sessionStorage`.
- **Reset Setup** clears saved setup progress while retaining the stored key. Clearing browser storage can remove the only local copy of a generated key, so preserve it first if the address still holds funds.
- Target TPS controls batch pacing. Signing time and request latency also affect the achieved rate.
- A successful HTTP response increments the sent count. Use the status stream or a transaction lookup to check acceptance and confirmation.
- Failed batches advance the saved output cursor and are not retried automatically. A timeout can leave the broadcast outcome uncertain; inspect the exported transaction IDs before reusing outputs.

## Run in a cluster

`cli/` is a headless version for load-testing a broadcaster from inside Kubernetes. It is built into `ghcr.io/bsv-blockchain-demos/blast:<commit sha>` by `.github/workflows/image.yml` on every push to `main` that touches it.

Each process makes a throwaway key, asks the teranode-coinbase service (`RequestFunds` over gRPC) for funding transactions, which coinbase broadcasts to teranode itself (they pay no fee, so a broadcaster's fee floor would reject them). It then spends each output back to itself minus `FEE_SATS` in `POST /txs` batches at `TPS`, so the funds last for a long time. It keeps `SSE_CONNECTIONS` `/events` streams open and prints one JSON stats line every `STATS_INTERVAL_S` seconds. `TPS=0` runs only the SSE listeners.

| Variable | Default |
| --- | --- |
| `BROADCASTER_URL` | `http://api-server.arcade-v2.svc.cluster.local:8080` |
| `SSE_URL` | `http://sse.arcade-v2.svc.cluster.local:8082` |
| `COINBASE_GRPC` | `coinbase.dev-ovh-1-scale-1.svc.cluster.local:8093` |
| `TPS`, `BATCH_SIZE`, `MAX_INFLIGHT` | `100`, `50`, `8` |
| `FUNDING_REQUESTS`, `SPLITS` | `10`, `900` (spendable outputs = requests x splits) |
| `FEE_SATS`, `TIMEOUT_MS` | `25`, `10000` |
| `SSE_CONNECTIONS`, `STATS_INTERVAL_S` | `1`, `10` |
| `API_KEY`, `CALLBACK_TOKEN` | empty, random UUID |

Signing runs on one core, at roughly 500-700 transactions per second per process. Run more replicas for higher load. `npm test` covers the gRPC framing and the recycle transaction.

## Source guide

| File | Responsibility |
| --- | --- |
| [src/App.jsx](src/App.jsx) | Configuration, funding, setup and test controls. |
| [src/buildSetupTx.js](src/buildSetupTx.js) | Setup transaction construction and signing. |
| [src/blastWorker.js](src/blastWorker.js) | Load-test transaction construction and batch submission. |
| [src/SseStream.jsx](src/SseStream.jsx) | Live status events. |
| [src/woc.js](src/woc.js) | WhatsOnChain UTXO lookup. |

## Licence

**Open BSV Licence v6.** See [LICENSE.txt](LICENSE.txt) for the full terms. The licence applies to this project's original code and documentation and restricts use to the BSV blockchain defined in the licence. Third-party code, assets and referenced standards retain their respective terms.
