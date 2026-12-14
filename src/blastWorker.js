import { Transaction, Script, P2PKH, PrivateKey } from '@bsv/sdk'
import { postWithRetry } from './postWithRetry.js'

// OP_FALSE OP_RETURN 7e57 → 0x00 0x6a 0x02 0x7e 0x57
const RETURN_SCRIPT = Script.fromHex('006a027e57')

let workerP2PKH = null
let workerPrivateKey = null
let workerAddress = null

// Transaction.hash() returns little-endian bytes; txid hex is big-endian
function txidToHashBytes(txidHex) {
  const bytes = []
  for (let i = 0; i < txidHex.length; i += 2) {
    bytes.push(parseInt(txidHex.slice(i, i + 2), 16))
  }
  return bytes.reverse()
}

let aborted = false
let timer = null
const setupHashBytes = new Map() // setup txid → hash bytes

// Map a flat output index across all setup transactions to its (txid, vout).
function locateOutput(setups, index) {
  for (const { txid, count } of setups) {
    if (index < count) return { txid, vout: index }
    index -= count
  }
  throw new Error(`Output index out of range`)
}

async function buildBlastTx(setupTxid, vout, satoshisPerOutput) {
  if (!setupHashBytes.has(setupTxid)) setupHashBytes.set(setupTxid, txidToHashBytes(setupTxid))
  const hashBytes = setupHashBytes.get(setupTxid)

  const lockingScript = workerP2PKH.lock(workerAddress)
  const stubOutputs = new Array(vout + 1)
  stubOutputs[vout] = { lockingScript, satoshis: satoshisPerOutput }

  const tx = new Transaction()
  tx.addInput({
    sourceTXID: setupTxid,
    sourceOutputIndex: vout,
    sourceTransaction: { outputs: stubOutputs, hash: () => hashBytes },
    unlockingScriptTemplate: workerP2PKH.unlock(workerPrivateKey, 'all', false, satoshisPerOutput, lockingScript),
    sequence: 0xFFFFFFFF
  })
  tx.addOutput({ lockingScript: RETURN_SCRIPT, satoshis: 0 })
  await tx.sign()
  return tx
}

async function broadcastBatch(hostUrl, txs, callbackToken, apiKey) {
  const rawTxs = txs.map(tx => tx.toEF())
  const headers = { 'Content-Type': 'application/octet-stream' }
  if (callbackToken) headers['X-CallbackToken'] = callbackToken
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const res = await postWithRetry(`${hostUrl}/txs`, {
    headers,
    body: new Uint8Array(rawTxs.flat())
  }, { timeoutMs: 3_000, isAborted: () => aborted })

  if (!res.ok) {
    const text = await res.text().catch(() => res.status.toString())
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
  }

  return res.json()
}

self.onmessage = async ({ data }) => {
  if (data.type === 'stop') {
    aborted = true
    if (timer) clearTimeout(timer)
    self.postMessage({ type: 'done', reason: 'aborted' })
    return
  }

  if (data.type !== 'start') return

  const { hostUrl, setups, satoshisPerOutput, startVout, batchSize, intervalMs, wif, address, callbackToken, apiKey } = data
  aborted = false
  setupHashBytes.clear()
  const setupOutputCount = setups.reduce((s, x) => s + x.count, 0)
  workerP2PKH = new P2PKH()
  workerPrivateKey = PrivateKey.fromWif(wif)
  workerAddress = address
  let nextVout = startVout

  async function runBatch() {
    if (aborted) return
    if (nextVout >= setupOutputCount) {
      self.postMessage({ type: 'done', reason: 'exhausted', nextVout })
      return
    }

    const batchEnd = Math.min(nextVout + batchSize, setupOutputCount)
    const txs = []
    const txids = []
    for (let v = nextVout; v < batchEnd; v++) {
      const { txid, vout } = locateOutput(setups, v)
      const tx = await buildBlastTx(txid, vout, satoshisPerOutput)
      txs.push(tx)
      txids.push(tx.id('hex'))
    }
    const batchStartVout = nextVout
    nextVout = batchEnd

    try {
      const results = await broadcastBatch(hostUrl, txs, callbackToken, apiKey)
      if (!aborted) {
        self.postMessage({
          type: 'batch',
          results: Array.isArray(results) ? results : [],
          txids,
          batchStartVout,
          nextVout,
          txCount: txs.length
        })
      }
    } catch (err) {
      if (!aborted) {
        self.postMessage({
          type: 'batch_error',
          error: err.message,
          txids,
          batchStartVout,
          nextVout,
          txCount: txs.length
        })
      }
    }

    if (!aborted && nextVout < setupOutputCount) {
      timer = setTimeout(runBatch, intervalMs)
    } else if (!aborted) {
      self.postMessage({ type: 'done', reason: 'exhausted', nextVout })
    }
  }

  runBatch()
}
