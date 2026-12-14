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

## Scaling test network (tstn)

The tstn network has no WhatsOnChain UTXO API, so **Fetch UTXOs** is disabled for it. Fund the address out of band and paste the funding transactions into **Import UTXOs** instead.

1. Select **Scaling Testnet (tstn)**. The Host URL defaults to `https://broadcast.whatsonchain.com/tstn`. Selecting it without an API key also sets **Batch Size** to 1.
2. Generate or import a key and copy the displayed address. Keep the WIF: it is the only way to spend the funds.
3. Fund the address, as described in [Funding a tstn address](#funding-a-tstn-address).
4. Paste the funding transactions into **Import UTXOs** and select it. Every output paying the address is imported. Separate several transactions or `txid:vout:satoshis` entries with newlines; duplicates are ignored. Each import replaces the previous one, so paste everything at once.
5. Continue from **Build & Broadcast** as usual.

Import works on any network, so it also suits funding that WhatsOnChain has not indexed yet.

Without an **API Key** the tstn broadcaster applies its anonymous tier: 600 transactions per minute and one transaction per `/txs` request, so keep **Batch Size** at 1 or supply a key. BLAST waits and retries when the broadcaster answers `429`.

### Funding a tstn address

BLAST needs the funding transaction, or its outpoints, rather than a balance lookup. Any tstn wallet or funding service you have access to will do, as long as it can show you one of:

- the raw transaction hex, in Extended Format or plain;
- the outpoint and amount, entered as `txid:vout:satoshis`.

Plan for about 27.4 satoshis per output at the default 24 satoshis per output, so 100,000 satoshis covers about 3,600 outputs. Several smaller payments work as well as one large one: paste them all into **Import UTXOs** together, one per line, and the setup step spends every imported output. No separate consolidation is needed.

After a setup, BLAST puts the change output back into **Import UTXOs** and keeps it across reloads, so the leftover balance can fund the next setup. If a large setup fails or is stopped after its split transaction was broadcast, the unspent split outputs are offered the same way, so **Build & Broadcast** can retry without new funding.

## Large output counts

**Output Count** has no upper limit, so check it before broadcasting on mainnet: any count your balance covers is spent. An **Output Count** above 10,000 is spread over several setup transactions of at most 10,000 outputs each. BLAST first broadcasts a split transaction with one output per setup transaction, sized to cover that transaction's outputs and fee exactly, then broadcasts the setup transactions in order. The load test runs through all of them in sequence.

Each output costs its **Sats Per Output** plus about 3.4 satoshis of setup fee, so 1 BSV at 24 satoshis per output yields about 3.6 million outputs. If a setup broadcast fails partway, BLAST keeps the setup transactions already broadcast and puts the unspent split outputs into **Import UTXOs**. **Stop Setup & Enable Blast** stops after the current setup transaction and lets the test start on the setup transactions already broadcast. For export, BLAST retains the most recent 200,000 transaction IDs.

## Arcade connection

The default host is the WhatsOnChain broadcaster for the selected network (`https://broadcast.whatsonchain.com/`, `/testnet/` or `/tstn`). The target service must permit requests from the browser and expose these interfaces:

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

## Source guide

| File | Responsibility |
| --- | --- |
| [src/App.jsx](src/App.jsx) | Configuration, funding, setup and test controls. |
| [src/buildSetupTx.js](src/buildSetupTx.js) | Setup transaction construction and signing. |
| [src/blastWorker.js](src/blastWorker.js) | Load-test transaction construction and batch submission. |
| [src/importUtxos.js](src/importUtxos.js) | Parsing pasted funding transactions and `txid:vout:satoshis` entries. |
| [src/postWithRetry.js](src/postWithRetry.js) | Broadcast `POST` with retry on `429`. |
| [src/SseStream.jsx](src/SseStream.jsx) | Live status events. |
| [src/woc.js](src/woc.js) | WhatsOnChain UTXO lookup. |

## Licence

**Open BSV Licence v6.** See [LICENSE.txt](LICENSE.txt) for the full terms. The licence applies to this project's original code and documentation and restricts use to the BSV blockchain defined in the licence. Third-party code, assets and referenced standards retain their respective terms.
