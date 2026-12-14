import { useState, useRef, useEffect, useMemo } from 'react'
import { PrivateKey, P2PKH, WalletClient } from '@bsv/sdk'
import { QRCodeSVG } from 'qrcode.react'
import { fetchUTXOs } from './woc.js'
import { importUTXOs } from './importUtxos.js'
import { postWithRetry } from './postWithRetry.js'
import { buildSetupTx, buildFanoutTx, estimateFee } from './buildSetupTx.js'
import SseStream from './SseStream.jsx'
import { TxidCopy } from './Txid.jsx'

const PERSIST_KEY = 'blast_state'
const WIF_KEY = 'blast_wif'
const API_KEY_KEY = 'blast_api_key'
const CALLBACK_TOKEN_KEY = 'blast_callback_token'
// Unspent split outputs left by a failed or stopped setup, as Import UTXOs text.
const UNSPENT_KEY = 'blast_unspent_split'
// Larger output counts are spread over several setup transactions funded by one split transaction.
const MAX_OUTPUTS_PER_SETUP_TX = 10_000
// Keep at most this many txids for export so multi-million output runs don't exhaust tab memory.
const MAX_EXPORT_TXIDS = 200_000

function getOrCreateCallbackToken() {
  let t = sessionStorage.getItem(CALLBACK_TOKEN_KEY)
  if (!t) {
    t = crypto.randomUUID()
    sessionStorage.setItem(CALLBACK_TOKEN_KEY, t)
  }
  return t
}

function ts() {
  return new Date().toLocaleTimeString('en', { hour12: false })
}

function shortTxid(txid) {
  if (!txid || txid.length < 16) return txid
  return `${txid.slice(0, 8)}…${txid.slice(-8)}`
}

function loadPersist() {
  try { return JSON.parse(localStorage.getItem(PERSIST_KEY)) ?? {} } catch { return {} }
}

// Setup transactions as [{ txid, count }], including state saved before multi-setup support.
function loadSetups(saved) {
  if (Array.isArray(saved.setups)) return saved.setups
  return saved.setupTxid ? [{ txid: saved.setupTxid, count: saved.setupOutputCount ?? 0 }] : []
}

function savePersist(obj) {
  try { localStorage.setItem(PERSIST_KEY, JSON.stringify(obj)) } catch {}
}

function loadWif() {
  try { return localStorage.getItem(WIF_KEY) ?? '' } catch { return '' }
}

function saveWif(wif) {
  try { localStorage.setItem(WIF_KEY, wif) } catch {}
}

function loadUnspent() {
  try { return localStorage.getItem(UNSPENT_KEY) ?? '' } catch { return '' }
}

function saveUnspent(text) {
  try {
    if (text) localStorage.setItem(UNSPENT_KEY, text)
    else localStorage.removeItem(UNSPENT_KEY)
  } catch {}
}

function loadApiKey() {
  try { return localStorage.getItem(API_KEY_KEY) ?? '' } catch { return '' }
}

function saveApiKey(apiKey) {
  try {
    if (apiKey) localStorage.setItem(API_KEY_KEY, apiKey)
    else localStorage.removeItem(API_KEY_KEY)
  } catch {}
}

const DEFAULT_HOST_URLS = {
  main: 'https://broadcast.whatsonchain.com/',
  test: 'https://broadcast.whatsonchain.com/testnet/',
  tstn: 'https://broadcast.whatsonchain.com/tstn',
}
const LEGACY_DEFAULT_HOST_URL = 'https://arcade-v2-us-1.bsvblockchain.tech'

function isDefaultHostUrl(url) {
  const trimmed = url.trim()
  return !trimmed || trimmed === LEGACY_DEFAULT_HOST_URL || Object.values(DEFAULT_HOST_URLS).includes(trimmed)
}

export default function App() {
  const [network, setNetwork] = useState(() => loadPersist().network ?? 'main')
  const [hostUrl, setHostUrl] = useState(() => loadPersist().hostUrl ?? DEFAULT_HOST_URLS[loadPersist().network ?? 'main'])
  const [apiKey, setApiKey] = useState(() => loadApiKey())
  const [wifKey, setWifKey] = useState(() => loadWif())
  const [outputCount, setOutputCount] = useState(100)
  const [satoshisPerOutput, setSatoshisPerOutput] = useState(() => loadPersist().satoshisPerOutput ?? 24)
  const [fundAmount, setFundAmount] = useState(10000)
  const [fundStatus, setFundStatus] = useState('')
  const [fundError, setFundError] = useState('')

  const [phase, setPhase] = useState('idle')
  const [setupStatus, setSetupStatus] = useState('')
  const [setupError, setSetupError] = useState('')

  const [utxos, setUtxos] = useState(null)
  const [utxoImport, setUtxoImport] = useState(() => loadUnspent())
  const [setups, setSetups] = useState(() => loadSetups(loadPersist()))
  const [setupSatoshisPerOutput, setSetupSatoshisPerOutput] = useState(() => loadPersist().satoshisPerOutput ?? 24)
  const [nextVout, setNextVout] = useState(() => loadPersist().nextVout ?? 0)

  const [blastRate, setBlastRate] = useState(10)
  const [batchSize, setBatchSize] = useState(10)

  const [log, setLog] = useState([])
  const [stats, setStats] = useState({ sent: 0, errors: 0, batches: 0, tps: 0 })

  const callbackTokenRef = useRef(null)
  if (callbackTokenRef.current === null) callbackTokenRef.current = getOrCreateCallbackToken()

  const workerRef = useRef(null)
  const setupStopRef = useRef(false)
  const setupRunningRef = useRef(false)
  // Set when a blast starts while setup is still broadcasting; that blast then owns the cursor.
  const blastDuringSetupRef = useRef(false)
  const tpsCounterRef = useRef({ count: 0, lastTime: Date.now() })
  const allTxidsRef = useRef([])

  // Derive address from WIF + network
  const { address, keyError } = useMemo(() => {
    if (!wifKey.trim()) return { address: null, keyError: null }
    try {
      const key = PrivateKey.fromWif(wifKey.trim())
      return { address: key.toAddress(network === 'main' ? [0x00] : [0x6f]), keyError: null }
    } catch (e) {
      return { address: null, keyError: e.message }
    }
  }, [wifKey, network])

  // Persist WIF to localStorage whenever it changes (valid or not — user may be mid-paste)
  useEffect(() => {
    if (wifKey) saveWif(wifKey)
  }, [wifKey])

  useEffect(() => {
    saveApiKey(apiKey.trim())
  }, [apiKey])

  function generateRandomKey() {
    const key = PrivateKey.fromRandom()
    const wif = key.toWif(network === 'main' ? [0x80] : [0xef])
    setWifKey(wif)
    saveWif(wif)
  }

  const setupTxid = setups[0]?.txid ?? ''
  const setupOutputCount = setups.reduce((s, x) => s + x.count, 0)

  function recordTxid(txid) {
    const txids = allTxidsRef.current
    txids.push(txid)
    if (txids.length > MAX_EXPORT_TXIDS * 1.1) allTxidsRef.current = txids.slice(-MAX_EXPORT_TXIDS)
  }

  function addLog(entry) {
    setLog(prev => [{ id: Date.now() + Math.random(), time: ts(), ...entry }, ...prev].slice(0, 5000))
  }

  function clearLog() {
    setLog([])
    allTxidsRef.current = []
  }

  function downloadTxids() {
    const txids = allTxidsRef.current
    if (txids.length === 0) return
    const blob = new Blob([txids.join('\n') + '\n'], { type: 'text/plain' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `blast-txids-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
  }

  // Autofill the host for the selected network unless the user has entered a custom one.
  function changeNetwork(next) {
    setNetwork(next)
    if (isDefaultHostUrl(hostUrl)) setHostUrl(DEFAULT_HOST_URLS[next])
    // The anonymous tstn tier accepts one transaction per /txs request.
    if (next === 'tstn' && !apiKey.trim()) setBatchSize(1)
  }

  function resetSetup() {
    savePersist({ hostUrl, network, satoshisPerOutput })
    setSetups([])
    setNextVout(0)
    setPhase('idle')
    setSetupStatus('')
    setSetupError('')
    setUtxos(null)
  }

  async function handleFundViaWallet() {
    if (!address) return
    setFundError('')
    setFundStatus('Opening wallet…')
    try {
      const wallet = new WalletClient()
      const lockingScript = new P2PKH().lock(address).toHex()
      const result = await wallet.createAction({
        description: 'Fund blast tester address',
        outputs: [{
          lockingScript,
          satoshis: parseInt(fundAmount),
          outputDescription: `blast address ${address.slice(0, 8)}…`
        }]
      })
      setFundStatus(`Sent — txid: ${shortTxid(result.txid ?? '')}`)
      addLog({ type: 'info', msg: `Funded ${parseInt(fundAmount).toLocaleString()} sats via wallet · txid ${shortTxid(result.txid ?? '')}` })
    } catch (err) {
      setFundError(err.message)
      setFundStatus('')
    }
  }

  async function handleFetchUTXOs() {
    setSetupError('')
    if (!address) { setSetupError('Invalid WIF key'); return }
    try {
      setSetupStatus(`Fetching UTXOs for ${address}…`)
      const data = await fetchUTXOs(address, network)
      if (data.length === 0) throw new Error('No UTXOs found for this address')
      setUtxos(data)
      const total = data.reduce((s, u) => s + u.value, 0)
      setSetupStatus(`${data.length} UTXOs · ${total.toLocaleString()} sats`)
      addLog({ type: 'info', msg: `Fetched ${data.length} UTXOs (${total.toLocaleString()} sats) for ${address}` })
    } catch (err) {
      setSetupError(err.message)
      setSetupStatus('')
    }
  }

  function handleImportUTXOs() {
    setSetupError('')
    if (!address) { setSetupError('Invalid WIF key'); return }
    try {
      const data = importUTXOs(utxoImport, address)
      const total = data.reduce((s, u) => s + u.value, 0)
      setUtxos(data)
      setSetupStatus(`${data.length} UTXOs · ${total.toLocaleString()} sats`)
      addLog({ type: 'info', msg: `Imported ${data.length} UTXOs (${total.toLocaleString()} sats) for ${address}` })
    } catch (err) {
      setSetupError(err.message)
      setSetupStatus('')
    }
  }

  async function handleBroadcastSetup() {
    setSetupError('')
    if (!address) { setSetupError('Invalid WIF key'); return }
    try {
      const privateKey = PrivateKey.fromWif(wifKey.trim())
      const count = parseInt(outputCount)
      const satsEach = parseInt(satoshisPerOutput)
      if (!(count > 0)) { setSetupError('Output Count must be at least 1'); return }
      if (!(satsEach > 0)) { setSetupError('Sats Per Output must be at least 1'); return }
      const callbackToken = callbackTokenRef.current
      const arcUrl = hostUrl.replace(/\/$/, '')
      setupStopRef.current = false
      setupRunningRef.current = true
      blastDuringSetupRef.current = false
      setPhase('setup')
      setSetupStatus('Building setup transaction…')

      async function broadcast(tx) {
        const headers = {
          'Content-Type': 'application/octet-stream',
          'X-CallbackToken': callbackToken
        }
        if (apiKey.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`
        const res = await postWithRetry(`${arcUrl}/tx`, {
          headers,
          body: new Uint8Array(tx.toEF())
        }, { timeoutMs: 30_000, isAborted: () => setupStopRef.current })
        const text = await res.text()
        let result = null
        try { result = JSON.parse(text) } catch {}
        if (!res.ok) {
          throw new Error(result?.detail ?? result?.message ?? `HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`)
        }
        return result ?? {}
      }

      const sizes = []
      for (let left = count; left > 0; left -= MAX_OUTPUTS_PER_SETUP_TX) {
        sizes.push(Math.min(MAX_OUTPUTS_PER_SETUP_TX, left))
      }

      // One setup tx spends the UTXOs directly. Several are each funded by an output of a split
      // tx sized to cover its outputs and fee exactly, so the setup txs carry no change.
      let setupUtxos = [utxos]
      let split = null
      let splitTxid = null
      if (sizes.length > 1) {
        const values = sizes.map(n => n * satsEach + estimateFee(1, n, true))
        setSetupStatus(`Broadcasting split transaction for ${sizes.length} setup txs…`)
        split = await buildFanoutTx({ utxos, privateKey, address, values })
        const result = await broadcast(split)
        splitTxid = split.id('hex')
        recordTxid(splitTxid)
        addLog({ type: 'setup', txid: splitTxid, status: result.txStatus ?? 'BROADCAST', msg: `Split tx · ${sizes.length} setup inputs` })
        setupUtxos = values.map((value, i) => [{ tx_hash: splitTxid, tx_pos: i, value }])
      }

      // The split's inputs are now spent. Its outputs from `from` onwards (including change) are
      // still unspent: offer them for import and keep them across reloads so they aren't stranded.
      function keepUnspentSplit(from) {
        const lines = split.outputs.slice(from).map((o, j) => `${splitTxid}:${from + j}:${o.satoshis}`)
        const text = lines.join('\n')
        saveUnspent(text)
        setUtxoImport(text)
        setUtxos(lines.length ? lines.map(l => {
          const [tx_hash, tx_pos, value] = l.split(':')
          return { tx_hash, tx_pos: parseInt(tx_pos), value: parseInt(value) }
        }) : null)
        addLog({ type: 'info', msg: `Unspent split outputs (in Import UTXOs, saved locally):\n${text}` })
      }

      // Change outputs back to the address, which the blast never spends.
      const changeLines = []
      if (split && split.outputs.length > sizes.length) {
        changeLines.push(`${splitTxid}:${sizes.length}:${split.outputs[sizes.length].satoshis}`)
      }

      const done = []
      let stopped = false
      for (let i = 0; i < sizes.length; i++) {
        if (setupStopRef.current) {
          stopped = true
          addLog({ type: 'info', msg: `Setup stopped after ${done.length} / ${sizes.length} setup txs` })
          if (split) keepUnspentSplit(i)
          break
        }
        if (sizes.length > 1) setSetupStatus(`Broadcasting setup ${i + 1} / ${sizes.length}…`)
        const tx = await buildSetupTx({
          utxos: setupUtxos[i],
          privateKey,
          address,
          outputCount: sizes[i],
          satoshisPerOutput: satsEach
        })
        let result
        try {
          result = await broadcast(tx)
        } catch (err) {
          if (split) keepUnspentSplit(i)
          if (done.length === 0) {
            if (split) throw new Error(`${err.message}. The split tx was broadcast; its outputs are in Import UTXOs, so Build & Broadcast again to retry.`)
            throw err
          }
          // Keep what was broadcast; split outputs i onwards stay unspent.
          addLog({ type: 'error', msg: `Setup ${i + 1} / ${sizes.length} failed: ${err.message}. Continuing with ${done.length} setup txs; split ${shortTxid(splitTxid)} outputs ${i}+ are unspent.` })
          break
        }
        const txid = tx.id('hex')
        if (tx.outputs.length > sizes[i]) changeLines.push(`${txid}:${sizes[i]}:${tx.outputs[sizes[i]].satoshis}`)
        done.push({ txid, count: sizes[i] })
        setSetups([...done])
        setSetupSatoshisPerOutput(satsEach)
        // A blast started with Stop Setup & Enable Blast owns the output cursor; don't reset it.
        const vout = blastDuringSetupRef.current ? (loadPersist().nextVout ?? 0) : 0
        savePersist({ hostUrl, network, setups: done, satoshisPerOutput: satsEach, nextVout: vout })
        recordTxid(txid)
        addLog({ type: 'setup', txid, status: result.txStatus ?? 'BROADCAST', msg: `Setup tx · ${sizes[i]} outputs` })
      }

      if (done.length === sizes.length) {
        // Offer the change for the next setup; on tstn nothing else would find it again.
        const text = changeLines.join('\n')
        saveUnspent(text)
        setUtxoImport(text)
        if (text) addLog({ type: 'info', msg: `Change outputs (in Import UTXOs, saved locally):\n${text}` })
      }
      const total = done.reduce((s, x) => s + x.count, 0)
      if (done.length === 0) {
        setPhase('idle')
        setSetupStatus('Setup stopped before any setup transaction')
        return
      }
      setSetupStatus(stopped
        ? `Stopped — ${total.toLocaleString()} outputs in ${done.length} setup txs`
        : `Ready — ${total.toLocaleString()} outputs available`)
      // A blast started with Stop Setup & Enable Blast owns the phase and output cursor.
      if (blastDuringSetupRef.current) return
      setNextVout(0)
      setPhase('ready')
    } catch (err) {
      setSetupError(err.message)
      setPhase('idle')
      setSetupStatus('')
    } finally {
      setupRunningRef.current = false
    }
  }

  function handleStartBlast() {
    if (!setupTxid || phase !== 'ready' || workerRef.current) return
    if (setupRunningRef.current) blastDuringSetupRef.current = true
    if (nextVout >= setupOutputCount) {
      addLog({ type: 'info', msg: 'All outputs spent — reset setup to start again' })
      return
    }

    const rate = parseFloat(blastRate) || 10
    const batch = parseInt(batchSize) || 10
    const intervalMs = Math.max(50, Math.round((batch / rate) * 1000))

    setPhase('blasting')
    tpsCounterRef.current = { count: 0, lastTime: Date.now() }
    const arcUrl = hostUrl.replace(/\/$/, '')
    const callbackToken = callbackTokenRef.current
    addLog({ type: 'info', msg: `Blast start — ${rate} TPS · batch ${batch} · interval ${intervalMs}ms · from vout ${nextVout}` })

    const BlastWorker = new Worker(new URL('./blastWorker.js', import.meta.url), { type: 'module' })
    workerRef.current = BlastWorker

    BlastWorker.onmessage = ({ data }) => {
      if (data.type === 'batch') {
        const { txids, nextVout: nv, txCount } = data
        setNextVout(nv)
        savePersist({ ...loadPersist(), nextVout: nv })

        const now = Date.now()
        tpsCounterRef.current.count += txCount
        const elapsed = (now - tpsCounterRef.current.lastTime) / 1000
        if (elapsed >= 1) {
          const tps = Math.round(tpsCounterRef.current.count / elapsed)
          tpsCounterRef.current = { count: 0, lastTime: now }
          setStats(s => ({ ...s, tps }))
        }

        setStats(s => ({ ...s, sent: s.sent + txCount, batches: s.batches + 1 }))

        if (Array.isArray(txids)) {
          for (const txid of txids) {
            recordTxid(txid)
            addLog({ type: 'blast', txid, status: 'SENT' })
          }
        }
      }

      if (data.type === 'batch_error') {
        const { error, txids, txCount, nextVout: nv } = data
        setNextVout(nv)
        savePersist({ ...loadPersist(), nextVout: nv })
        setStats(s => ({ ...s, errors: s.errors + txCount }))
        if (Array.isArray(txids)) {
          for (const txid of txids) {
            recordTxid(txid)
            addLog({ type: 'error', txid, msg: error })
          }
        } else {
          addLog({ type: 'error', msg: `Batch error (${txCount} txs): ${error}` })
        }
      }

      if (data.type === 'done') {
        setPhase('ready')
        addLog({ type: 'info', msg: `Blast done — ${data.reason}` })
        BlastWorker.terminate()
        workerRef.current = null
      }
    }

    BlastWorker.onerror = (e) => {
      addLog({ type: 'error', msg: `Worker error: ${e.message}` })
      BlastWorker.terminate()
      workerRef.current = null
      setPhase('ready')
    }

    BlastWorker.postMessage({
      type: 'start',
      hostUrl: arcUrl,
      setups,
      satoshisPerOutput: setupSatoshisPerOutput,
      startVout: nextVout,
      batchSize: batch,
      intervalMs,
      wif: wifKey.trim(),
      address,
      callbackToken,
      apiKey: apiKey.trim()
    })
  }

  function handleAbort() {
    if (workerRef.current) {
      workerRef.current.postMessage({ type: 'stop' })
      setTimeout(() => {
        if (workerRef.current) { workerRef.current.terminate(); workerRef.current = null }
        setPhase('ready')
        addLog({ type: 'info', msg: 'Blast aborted' })
      }, 500)
    }
  }

  function handleResumeFromSaved() {
    const saved = loadPersist()
    const savedSetups = loadSetups(saved)
    if (savedSetups.length === 0) return
    setSetups(savedSetups)
    setSetupSatoshisPerOutput(saved.satoshisPerOutput ?? 24)
    setNextVout(saved.nextVout ?? 0)
    if (saved.hostUrl) setHostUrl(saved.hostUrl)
    setPhase('ready')
    addLog({ type: 'info', msg: `Resumed: ${savedSetups.length} setup txs from ${shortTxid(savedSetups[0].txid)}, next output ${saved.nextVout ?? 0}` })
  }

  useEffect(() => {
    return () => {
      if (workerRef.current) workerRef.current.terminate()
    }
  }, [])

  const saved = loadPersist()
  const savedSetups = loadSetups(saved)
  const hasResume = savedSetups.length > 0
  // tstn (the scaling test network) has no WhatsOnChain API; import UTXOs instead.
  const canFetchUtxos = Boolean(address) && Boolean(hostUrl.trim()) && phase === 'idle' && network !== 'tstn'
  const canImportUtxos = Boolean(address) && Boolean(utxoImport.trim()) && phase === 'idle'
  const canBroadcastSetup = utxos !== null && utxos.length > 0 && phase === 'idle'
  const canStartBlast = phase === 'ready' && Boolean(setupTxid) && nextVout < setupOutputCount
  const remaining = setupOutputCount - nextVout

  return (
    <div className="app">
      <div className="header">
        <h1>BLAST</h1>
        <span className="subtitle">ARCADE LOAD TESTER</span>
        <div style={{ flex: 1 }} />
        <span className={`badge badge-${phase === 'blasting' ? 'blasting' : phase === 'ready' ? 'ready' : phase === 'setup' ? 'setup' : 'idle'}`}>
          {phase === 'blasting' ? 'BLASTING' : phase === 'ready' ? 'READY' : phase === 'setup' ? 'SETUP' : 'IDLE'}
        </span>
      </div>

      <div className="body">
        <div className="panels">

          {/* Key & Address */}
          <div className="section section-key">
            <div className="section-title">Key</div>
            <div className="section-body">
              <div className="field">
                <label>WIF Private Key</label>
                <input
                  type="text"
                  value={wifKey}
                  onChange={e => setWifKey(e.target.value)}
                  placeholder="5J… or L… or K… (saved locally)"
                  disabled={phase === 'blasting'}
                />
              </div>
              {keyError && <div className="status-text err">{keyError}</div>}
              <button
                className="btn btn-secondary"
                onClick={generateRandomKey}
                disabled={phase === 'blasting'}
              >
                Generate Random Key
              </button>

              {address && (
                <div className="address-panel">
                  <div className="qr-wrap" onClick={!keyError ? handleFundViaWallet : undefined} title="Click to fund via connected wallet">
                    <QRCodeSVG
                      value={address}
                      size={180}
                      bgColor="transparent"
                      fgColor="#00d4aa"
                      level="M"
                    />
                    <div className="qr-overlay">Fund via Wallet</div>
                  </div>
                  <div className="address-string" onClick={() => navigator.clipboard?.writeText(address)} title="Click to copy">
                    {address}
                  </div>
                  <div className="field" style={{ marginTop: 4 }}>
                    <label>Fund Amount (sats)</label>
                    <input
                      type="number"
                      value={fundAmount}
                      onChange={e => setFundAmount(e.target.value)}
                      min={1000}
                    />
                  </div>
                  <button className="btn btn-primary" onClick={handleFundViaWallet}>
                    Fund via Wallet
                  </button>
                  {fundStatus && <div className="status-text ok">{fundStatus}</div>}
                  {fundError && <div className="status-text err">{fundError}</div>}
                </div>
              )}
            </div>
          </div>

          {/* Config */}
          <div className="section">
            <div className="section-title">Config</div>
            <div className="section-body">
              <div className="field">
                <label>Host URL</label>
                <input
                  value={hostUrl}
                  onChange={e => setHostUrl(e.target.value)}
                  placeholder="http://arcade.example.com"
                  disabled={phase === 'blasting'}
                />
              </div>
              <div className="field">
                <label>API Key</label>
                <input
                  type="password"
                  value={apiKey}
                  onChange={e => setApiKey(e.target.value)}
                  placeholder="Optional — sent as Authorization: Bearer"
                  autoComplete="off"
                  disabled={phase === 'blasting'}
                />
              </div>
              <div className="field">
                <label>Network</label>
                <select value={network} onChange={e => changeNetwork(e.target.value)} disabled={phase === 'blasting'}>
                  <option value="main">Mainnet</option>
                  <option value="test">Testnet</option>
                  <option value="tstn">Scaling Testnet (tstn)</option>
                </select>
              </div>
            </div>
          </div>

          {/* Resume banner */}
          {hasResume && phase === 'idle' && (
            <div className="resume-banner">
              <strong>Saved session found</strong>
              txid: {shortTxid(savedSetups[0]?.txid)}{savedSetups.length > 1 && ` + ${savedSetups.length - 1} more`}<br />
              next output: {saved.nextVout ?? 0} / {savedSetups.reduce((s, x) => s + x.count, 0)}
              <button className="btn btn-warn" style={{ marginTop: 8 }} onClick={handleResumeFromSaved}>
                Resume
              </button>
            </div>
          )}

          {/* Phase 1: Setup */}
          <div className="section">
            <div className="section-title">Phase 1 — Setup</div>
            <div className="section-body">
              <div className="field">
                <label>Output Count</label>
                <input type="number" value={outputCount} onChange={e => setOutputCount(e.target.value)} min={1} disabled={phase !== 'idle'} />
              </div>
              <div className="field">
                <label>Sats Per Output</label>
                <input type="number" value={satoshisPerOutput} onChange={e => setSatoshisPerOutput(e.target.value)} min={1} disabled={phase !== 'idle'} />
              </div>

              {utxos && (
                <div className="utxo-info">
                  {utxos.length} UTXOs · {utxos.reduce((s, u) => s + u.value, 0).toLocaleString()} sats
                </div>
              )}

              {setupStatus && (
                <div className={`status-text ${phase === 'ready' ? 'ok' : 'warn'}`}>
                  {setupStatus}
                </div>
              )}
              {setupError && <div className="status-text err">{setupError}</div>}

              <button className="btn btn-secondary" onClick={handleFetchUTXOs} disabled={!canFetchUtxos}>
                Fetch UTXOs
              </button>
              <div className="field">
                <label>Import UTXOs</label>
                <textarea
                  value={utxoImport}
                  onChange={e => setUtxoImport(e.target.value)}
                  placeholder="Funding tx hex (EF or raw), or txid:vout:satoshis per line"
                  rows={3}
                  spellCheck={false}
                  disabled={phase !== 'idle'}
                />
              </div>
              <button className="btn btn-secondary" onClick={handleImportUTXOs} disabled={!canImportUtxos}>
                Import UTXOs
              </button>
              <button className="btn btn-primary" onClick={handleBroadcastSetup} disabled={!canBroadcastSetup}>
                Build & Broadcast
              </button>

              {phase === 'setup' && (
                <button className="btn btn-secondary" onClick={() => { setupStopRef.current = true; setPhase('ready'); setSetupStatus('Manually enabled — setup stops after the current transaction') }}>
                  Stop Setup &amp; Enable Blast
                </button>
              )}

              {(phase === 'ready' || phase === 'blasting') && setupTxid && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div className="status-text ok">Setup: <TxidCopy txid={setupTxid} />{setups.length > 1 && ` + ${setups.length - 1} more`}</div>
                  <div className="status-text ok">{remaining.toLocaleString()} / {setupOutputCount.toLocaleString()} remaining</div>
                  <button className="btn btn-secondary" style={{ marginTop: 4 }} onClick={resetSetup} disabled={phase === 'blasting'}>
                    Reset Setup
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Phase 2: Blast */}
          <div className="section">
            <div className="section-title">Phase 2 — Blast</div>
            <div className="section-body">
              <div className="field">
                <label>Target TPS</label>
                <input type="number" value={blastRate} onChange={e => setBlastRate(e.target.value)} min={0.1} step={1} disabled={phase === 'blasting'} />
              </div>
              <div className="field">
                <label>Batch Size (txs per /txs call)</label>
                <input type="number" value={batchSize} onChange={e => setBatchSize(e.target.value)} min={1} max={1000} disabled={phase === 'blasting'} />
              </div>

              {network === 'tstn' && !apiKey.trim() && parseInt(batchSize) > 1 && (
                <div className="status-text warn">Without an API key the tstn broadcaster accepts one transaction per /txs request; set Batch Size to 1.</div>
              )}

              {phase === 'blasting' && (
                <div className="tps-display">
                  {stats.tps} <span style={{ fontSize: 12, color: 'var(--muted)' }}>TPS</span>
                </div>
              )}

              <div className="stats-grid">
                <div className="stat-box">
                  <div className="stat-value">{stats.sent.toLocaleString()}</div>
                  <div className="stat-label">Sent</div>
                </div>
                <div className="stat-box">
                  <div className="stat-value" style={{ color: stats.errors > 0 ? 'var(--err)' : 'var(--accent)' }}>
                    {stats.errors.toLocaleString()}
                  </div>
                  <div className="stat-label">Errors</div>
                </div>
              </div>

              <div className="btn-row">
                <button className="btn btn-primary" onClick={handleStartBlast} disabled={!canStartBlast}>
                  Start Blast
                </button>
                <button className="btn btn-danger" onClick={handleAbort} disabled={phase !== 'blasting'}>
                  Abort
                </button>
              </div>

              {!canStartBlast && phase === 'idle' && (
                <div className="status-text">Complete setup phase first</div>
              )}
            </div>
          </div>

        </div>{/* /panels */}

        {/* Log pane */}
        <div className="log-pane">
          <div className="log-header">
            <span>Transaction Log</span>
            <span style={{ display: 'flex', gap: 8 }}>
              <button className="clear-btn" onClick={downloadTxids}>download</button>
              <button className="clear-btn" onClick={clearLog}>clear</button>
            </span>
          </div>
          <div className="log-entries">
            {log.length === 0 && (
              <div style={{ color: 'var(--muted)', fontSize: 11, textAlign: 'center', marginTop: 40 }}>
                No transactions yet
              </div>
            )}
            {log.map(entry => (
              <div key={entry.id} className="log-entry">
                <span className="log-time">{entry.time}</span>
                <span className={`log-type log-type-${entry.type}`}>{entry.type}</span>
                <span className="log-content">
                  {entry.txid && <TxidCopy txid={entry.txid} />}
                  {entry.status && <span className={`log-status log-status-${entry.status}`}>{entry.status} </span>}
                  {entry.msg && <span className="log-msg">{entry.msg}</span>}
                </span>
              </div>
            ))}
          </div>
        </div>

        <SseStream arcUrl={hostUrl.replace(/\/$/, '')} callbackToken={callbackTokenRef.current} />
      </div>{/* /body */}
    </div>
  )
}
