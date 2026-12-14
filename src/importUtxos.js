import { Transaction, P2PKH } from '@bsv/sdk'

// Parse pasted funding data into UTXOs for `address`. Accepts any mix, separated by whitespace, of
// raw transactions (Extended Format or plain hex), whose outputs paying `address` are imported,
// and `txid:vout:satoshis` entries.
export function importUTXOs(text, address) {
  const tokens = text.trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) throw new Error('Paste funding transactions or txid:vout:satoshis lines')

  const lock = new P2PKH().lock(address).toHex()
  const byOutpoint = new Map()
  for (const token of tokens) {
    for (const utxo of parseToken(token, lock, address)) {
      byOutpoint.set(`${utxo.tx_hash}:${utxo.tx_pos}`, utxo)
    }
  }
  return [...byOutpoint.values()]
}

function parseToken(token, lock, address) {
  if (/^[0-9a-fA-F]+$/.test(token) && token.length > 64) {
    let tx
    try {
      tx = Transaction.fromHexEF(token)
    } catch {
      try {
        tx = Transaction.fromHex(token)
      } catch (err) {
        throw new Error(`Could not parse transaction hex: ${err.message}`)
      }
    }
    const txid = tx.id('hex')
    const utxos = tx.outputs
      .map((o, i) => ({ tx_hash: txid, tx_pos: i, value: o.satoshis, script: o.lockingScript.toHex() }))
      .filter(u => u.script === lock)
      .map(({ script, ...u }) => u)
    if (utxos.length === 0) throw new Error(`Transaction ${txid} has no outputs paying ${address}`)
    return utxos
  }

  const m = token.match(/^([0-9a-fA-F]{64}):(\d+):(\d+)$/)
  if (!m) throw new Error(`Expected a transaction hex or txid:vout:satoshis, got "${token.slice(0, 80)}"`)
  return [{ tx_hash: m[1].toLowerCase(), tx_pos: parseInt(m[2]), value: parseInt(m[3]) }]
}
