import { Transaction, P2PKH, Utils } from '@bsv/sdk'

// Spend one of our P2PKH outputs back to ourselves, minus a fee (1-in-1-out).
// utxo = { txid, vout, satoshis }. The source tx is a stub carrying only the spent
// output, so a recycle chain never pins its ancestors in memory. Signing is
// deterministic (RFC 6979): rebuilding from the same utxo yields the same txid,
// which makes resubmitting after an uncertain failure idempotent.
export async function buildRecycleTx(utxo, key, lockingScript, feeSats) {
  const outputs = new Array(utxo.vout + 1)
  outputs[utxo.vout] = { lockingScript, satoshis: utxo.satoshis }
  const hash = Utils.toArray(utxo.txid, 'hex').reverse()

  const tx = new Transaction()
  tx.addInput({
    sourceTXID: utxo.txid,
    sourceOutputIndex: utxo.vout,
    sourceTransaction: { outputs, hash: () => hash },
    unlockingScriptTemplate: new P2PKH().unlock(key, 'all', false, utxo.satoshis, lockingScript),
    sequence: 0xffffffff
  })
  tx.addOutput({ lockingScript, satoshis: utxo.satoshis - feeSats })
  await tx.sign()
  return tx
}

// Our outputs in a funding tx, as pool entries.
export function ownOutputs(tx, lockingScriptHex) {
  const txid = tx.id('hex')
  const out = []
  tx.outputs.forEach((o, vout) => {
    if (o.lockingScript.toHex() === lockingScriptHex) out.push({ txid, vout, satoshis: o.satoshis })
  })
  return out
}
