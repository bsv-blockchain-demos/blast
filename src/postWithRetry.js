// POST, retrying while the broadcaster answers 429. A rate-limited request was not processed,
// so resending the same body is safe. Waits for Retry-After (seconds), or 1s if it is absent.
export async function postWithRetry(url, init, { timeoutMs, maxRetries = 60, isAborted = () => false } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { ...init, method: 'POST', signal: AbortSignal.timeout(timeoutMs) })
    if (res.status !== 429 || attempt >= maxRetries || isAborted()) return res
    const wait = Number(res.headers.get('Retry-After')) || 1
    const until = Date.now() + wait * 1000
    while (Date.now() < until && !isAborted()) await new Promise(resolve => setTimeout(resolve, 250))
  }
}
