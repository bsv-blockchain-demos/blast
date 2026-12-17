import { test } from 'node:test'
import assert from 'node:assert/strict'
import http2 from 'node:http2'
import { PrivateKey, P2PKH, Transaction, Spend } from '@bsv/sdk'
import { encodeRequestFunds, decodeRequestFunds, requestFunds } from './coinbase.mjs'
import { buildRecycleTx, ownOutputs } from './tx.mjs'

test('RequestFunds request encodes address and splits, leaving distribution to coinbase', () => {
  assert.deepEqual([...encodeRequestFunds('ab', 900)], [0x0a, 2, 0x61, 0x62, 0x18, 0x84, 0x07])
})

test('RequestFunds response decodes a multi-byte length tx field', () => {
  const tx = Buffer.alloc(300, 7)
  assert.deepEqual(decodeRequestFunds(Buffer.from([0x0a, 0xac, 0x02, ...tx])), tx)
})

test('requestFunds speaks gRPC framing over h2c', async () => {
  const server = http2.createServer()
  server.on('stream', (stream, headers) => {
    assert.equal(headers[':path'], '/coinbase_api.CoinbaseAPI/RequestFunds')
    stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true })
    stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }))
    const msg = Buffer.from([0x0a, 3, 1, 2, 3])
    const frame = Buffer.alloc(5 + msg.length)
    frame.writeUInt32BE(msg.length, 1)
    msg.copy(frame, 5)
    stream.end(frame)
  })
  await new Promise(r => server.listen(0, r))
  try {
    const tx = await requestFunds(`localhost:${server.address().port}`, 'addr', 10)
    assert.deepEqual([...tx], [1, 2, 3])
  } finally {
    server.close()
  }
})

test('recycle tx spends a funding output validly, pays the fee, and is deterministic', async () => {
  const key = PrivateKey.fromRandom()
  const lock = new P2PKH().lock(key.toAddress([0x00]))

  // A funding tx shaped like coinbase's: several outputs to our address.
  const funding = new Transaction()
  funding.addInput({ sourceTXID: '00'.repeat(32), sourceOutputIndex: 0, unlockingScript: lock, sequence: 0xffffffff })
  for (let i = 0; i < 3; i++) funding.addOutput({ lockingScript: lock, satoshis: 1000 })

  const utxos = ownOutputs(funding, lock.toHex())
  assert.equal(utxos.length, 3)

  const tx = await buildRecycleTx(utxos[2], key, lock, 25)
  assert.equal(tx.outputs[0].satoshis, 975)
  assert.equal((await buildRecycleTx(utxos[2], key, lock, 25)).id('hex'), tx.id('hex'))
  assert.ok(tx.toEF().length > 0)

  const spend = new Spend({
    sourceTXID: utxos[2].txid,
    sourceOutputIndex: 2,
    sourceSatoshis: 1000,
    lockingScript: lock,
    transactionVersion: tx.version,
    otherInputs: [],
    outputs: tx.outputs,
    inputIndex: 0,
    unlockingScript: tx.inputs[0].unlockingScript,
    inputSequence: 0xffffffff,
    lockTime: tx.lockTime
  })
  assert.ok(spend.validate())
})
