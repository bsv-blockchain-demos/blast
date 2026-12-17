// Headless BLAST for running inside the cluster: funds itself from teranode-coinbase,
// submits recycle transactions to the broadcaster API at a target rate, and holds
// SSE_CONNECTIONS /events streams open, counting status events. One JSON stats line
// per STATS_INTERVAL_S goes to stdout. TPS=0 runs the SSE listeners only.
import { PrivateKey, P2PKH, Transaction } from '@bsv/sdk'
import { requestFunds } from './coinbase.mjs'
import { buildRecycleTx, ownOutputs } from './tx.mjs'

function env(name, def) { return process.env[name]?.trim() || def }
function num(name, def, min = 0) {
  const v = Number(env(name, String(def)))
  if (!Number.isFinite(v) || v < min) throw new Error(`${name} must be a number >= ${min}, got "${process.env[name]}"`)
  return v
}

const cfg = {
  apiUrl: env('BROADCASTER_URL', 'http://api-server.arcade-v2.svc.cluster.local:8080').replace(/\/$/, ''),
  sseUrl: env('SSE_URL', 'http://sse.arcade-v2.svc.cluster.local:8082').replace(/\/$/, ''),
  coinbase: env('COINBASE_GRPC', 'coinbase.dev-ovh-1-scale-1.svc.cluster.local:8093'),
  apiKey: env('API_KEY', ''),
  callbackToken: env('CALLBACK_TOKEN', crypto.randomUUID()),
  tps: num('TPS', 100),
  batchSize: num('BATCH_SIZE', 50, 1),
  maxInflight: num('MAX_INFLIGHT', 8, 1),
  fundingRequests: num('FUNDING_REQUESTS', 10, 1),
  splits: num('SPLITS', 900, 1), // coinbase caps a funding tx at 900 outputs
  feeSats: num('FEE_SATS', 25, 0), // 1-in-1-out P2PKH is ~192 bytes; broadcaster floor defaults to 100 sat/kB
  timeoutMs: num('TIMEOUT_MS', 10_000, 1),
  sseConnections: num('SSE_CONNECTIONS', 1),
  statsIntervalS: num('STATS_INTERVAL_S', 10, 1)
}

// Ephemeral key per pod: funds are tstn coinbase outputs, so losing them on restart is fine.
const key = PrivateKey.fromRandom()
const address = key.toAddress([0x00]) // coinbase pays any base58 P2PKH; only the hash matters
const lockingScript = new P2PKH().lock(address)
const lockingScriptHex = lockingScript.toHex()

const stats = { sent: 0, rejected: 0, failed: 0, batches: 0, latencyMs: 0, starved: 0, dust: 0, sseEvents: 0, sseGaps: 0, sseErrors: 0, sseConnected: 0, statuses: {} }
const pool = [] // spendable { txid, vout, satoshis }
let inflight = 0

function log(obj) { console.log(JSON.stringify({ time: new Date().toISOString(), ...obj })) }
const sleep = ms => new Promise(r => setTimeout(r, ms))

function headers() {
  const h = { 'Content-Type': 'application/octet-stream', 'X-CallbackToken': cfg.callbackToken }
  if (cfg.apiKey) h.Authorization = `Bearer ${cfg.apiKey}`
  return h
}

async function post(path, body) {
  return fetch(`${cfg.apiUrl}${path}`, { method: 'POST', headers: headers(), body, signal: AbortSignal.timeout(cfg.timeoutMs) })
}

async function fundOnce() {
  // Coinbase broadcasts the funding tx to teranode itself: it pays zero fee, which
  // teranode accepts (minminingtxfee=0) but the broadcaster's fee floor rejects.
  const tx = Transaction.fromEF([...await requestFunds(cfg.coinbase, address, cfg.splits)])
  const outs = ownOutputs(tx, lockingScriptHex).filter(u => u.satoshis > cfg.feeSats)
  pool.push(...outs)
  log({ msg: 'funded', txid: tx.id('hex'), outputs: outs.length, satsEach: outs[0]?.satoshis, pool: pool.length })
}

let funded = 0
async function fund() {
  for (; funded < cfg.fundingRequests; funded++) await fundOnce()
}

// Coinbase outputs are small (~200 sats on tstn), so each recycle chain turns to dust
// after a few spends. Top the pool up whenever it falls below half its funded size.
let refilling = false
function refillIfLow() {
  if (refilling || pool.length >= (cfg.fundingRequests * cfg.splits) / 2) return
  refilling = true
  fundOnce()
    .catch(err => log({ msg: 'refill failed', error: err.message }))
    .finally(() => { refilling = false })
}

async function sendBatch(utxos) {
  const started = Date.now()
  const txs = []
  for (const u of utxos) txs.push(await buildRecycleTx(u, key, lockingScript, cfg.feeSats))
  try {
    const res = await post('/txs', new Uint8Array(txs.flatMap(tx => tx.toEF())))
    // shortcut: a 2xx counts every tx as accepted. A tx the broadcaster rejects per item
    // still returns its child to the pool, and that chain keeps failing; watch the
    // REJECTED count in stats and parse the per-tx response if it grows.
    if (res.ok) {
      await res.body?.cancel()
      stats.sent += txs.length
      stats.batches++
      stats.latencyMs += Date.now() - started
      for (const tx of txs) {
        const satoshis = tx.outputs[0].satoshis
        if (satoshis > cfg.feeSats) pool.push({ txid: tx.id('hex'), vout: 0, satoshis })
        else stats.dust++
      }
      return
    }
    const text = await res.text().catch(() => '')
    stats.rejected += txs.length
    log({ msg: 'batch rejected', status: res.status, body: text.slice(0, 300) })
  } catch (err) {
    stats.failed += txs.length
    log({ msg: 'batch failed', error: err.message })
  }
  // Not known to be accepted: spend the parents again. Deterministic signing rebuilds the
  // identical txs, so a batch that did land is resubmitted, not double-spent.
  pool.push(...utxos)
}

function tick() {
  refillIfLow()
  if (inflight >= cfg.maxInflight || pool.length === 0) { stats.starved++; return }
  inflight++
  sendBatch(pool.splice(0, cfg.batchSize)).finally(() => { inflight-- })
}

function handleFrame(frame, conn) {
  let event = 'message', data = '', id
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) data += line.slice(5).trim()
    else if (line.startsWith('id:')) id = line.slice(3).trim()
  }
  if (id) conn.lastId = id
  if (event === 'gap') { stats.sseGaps++; return }
  if (event === 'shutdown') { try { conn.retryMs = JSON.parse(data).reconnectAfterMs ?? conn.retryMs } catch {} return }
  if (event !== 'status' && event !== 'message') return
  stats.sseEvents++
  try {
    const status = JSON.parse(data).txStatus ?? 'unknown'
    stats.statuses[status] = (stats.statuses[status] ?? 0) + 1
  } catch {}
}

async function sseLoop(n) {
  const conn = { lastId: undefined, retryMs: 1000 }
  for (;;) {
    let connected = false
    try {
      const res = await fetch(`${cfg.sseUrl}/events?callbackToken=${encodeURIComponent(cfg.callbackToken)}`, {
        headers: conn.lastId ? { 'Last-Event-ID': conn.lastId } : {}
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      connected = true
      stats.sseConnected++
      conn.retryMs = 1000
      const decoder = new TextDecoder()
      let buf = ''
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true }).replace(/\r/g, '')
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
          handleFrame(buf.slice(0, i), conn)
          buf = buf.slice(i + 2)
        }
      }
    } catch (err) {
      stats.sseErrors++
      log({ msg: 'sse disconnected', conn: n, error: err.message })
    } finally {
      if (connected) stats.sseConnected--
    }
    await sleep(conn.retryMs)
  }
}

function reportStats() {
  let last = { ...stats }
  setInterval(() => {
    const s = cfg.statsIntervalS
    log({
      msg: 'stats',
      txRate: Math.round((stats.sent - last.sent) / s),
      sseRate: Math.round((stats.sseEvents - last.sseEvents) / s),
      avgBatchMs: stats.batches > last.batches ? Math.round((stats.latencyMs - last.latencyMs) / (stats.batches - last.batches)) : null,
      inflight,
      pool: pool.length,
      ...stats,
      statuses: { ...stats.statuses }
    })
    last = { ...stats }
  }, cfg.statsIntervalS * 1000)
}

process.on('SIGTERM', () => process.exit(0)) // node as PID 1 ignores SIGTERM by default
log({ msg: 'start', address, ...cfg, apiKey: cfg.apiKey ? '(set)' : '' })
reportStats()
for (let i = 0; i < cfg.sseConnections; i++) sseLoop(i)

if (cfg.tps > 0) {
  for (;;) {
    try { await fund(); break } catch (err) {
      log({ msg: 'funding failed, retrying in 30s', error: err.message })
      await sleep(30_000)
    }
  }
  const intervalMs = Math.max(1, Math.round((cfg.batchSize / cfg.tps) * 1000))
  log({ msg: 'blasting', intervalMs, pool: pool.length })
  setInterval(tick, intervalMs)
}
