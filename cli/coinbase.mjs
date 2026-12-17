// Minimal gRPC client for teranode-coinbase CoinbaseAPI.RequestFunds over h2c.
// Hand-rolled so the image needs no gRPC/protobuf dependencies: one unary call,
// one request message, one bytes field back.
import http2 from 'node:http2'

function varint(n) {
  const out = []
  while (n > 0x7f) { out.push((n & 0x7f) | 0x80); n = Math.floor(n / 128) }
  out.push(n)
  return out
}

// RequestFundsRequest { string address = 1; bool disableDistribute = 2; uint32 splits = 3; }
// disableDistribute is left false (proto3 default, so omitted): coinbase broadcasts the
// funding tx to teranode before it returns.
export function encodeRequestFunds(address, splits) {
  const a = Buffer.from(address)
  return Buffer.from([0x0a, ...varint(a.length), ...a, 0x18, ...varint(splits)])
}

// RequestFundsResponse { bytes tx = 1; } — tx is extended format (EF).
export function decodeRequestFunds(msg) {
  if (msg[0] !== 0x0a) throw new Error('RequestFundsResponse: missing tx field')
  let i = 1, len = 0, shift = 0, b
  do { b = msg[i++]; len += (b & 0x7f) * 2 ** shift; shift += 7 } while (b & 0x80)
  return msg.subarray(i, i + len)
}

export function requestFunds(target, address, splits, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const session = http2.connect(`http://${target}`)
    session.on('error', reject)
    const msg = encodeRequestFunds(address, splits)
    const frame = Buffer.alloc(5 + msg.length)
    frame.writeUInt32BE(msg.length, 1)
    msg.copy(frame, 5)

    const req = session.request({
      ':method': 'POST',
      ':path': '/coinbase_api.CoinbaseAPI/RequestFunds',
      'content-type': 'application/grpc',
      te: 'trailers'
    }, { signal: AbortSignal.timeout(timeoutMs) })

    const chunks = []
    let status, message
    const readStatus = h => {
      if (h['grpc-status'] !== undefined) { status = String(h['grpc-status']); message = h['grpc-message'] }
    }
    req.on('response', readStatus) // trailers-only error responses
    req.on('trailers', readStatus)
    req.on('data', c => chunks.push(c))
    req.on('error', err => { session.close(); reject(err) })
    req.on('end', () => {
      session.close()
      if (status !== '0') {
        return reject(new Error(`RequestFunds grpc-status ${status}: ${decodeURIComponent(message ?? '')}`))
      }
      const body = Buffer.concat(chunks)
      if (body.length < 5 || body[0] !== 0) return reject(new Error('RequestFunds: bad or compressed response frame'))
      resolve(decodeRequestFunds(body.subarray(5, 5 + body.readUInt32BE(1))))
    })
    req.end(frame)
  })
}
