process.env.PGLITE_DIR = 'memory://'
import { test } from 'node:test'
import assert from 'node:assert/strict'
const { isCloudflareWorkers } = await import('../src/db/index.js')

/**
 * The Worker used to open a raw TCP socket through `pg`, which the Workers runtime only emulates.
 * The emulation stalls, and /api/healthz reported `database: {ok: false, error: "timeout"}` at the
 * 2000ms mark while the database was fine. The fix keys off this detection, so the detection
 * itself has to be right: if it silently returned false, the Worker would quietly fall back to the
 * slow driver and the timeouts would come back with no error to show for it.
 */
const original = (globalThis as any).navigator

function withUserAgent(ua: string, fn: () => void) {
  ;(globalThis as any).navigator = { userAgent: ua }
  try {
    fn()
  } finally {
    if (original === undefined) delete (globalThis as any).navigator
    else (globalThis as any).navigator = original
  }
}

test('a Worker is detected by the exact runtime user agent', () => {
  withUserAgent('Cloudflare-Workers', () => {
    assert.equal(isCloudflareWorkers(), true)
  })
})

test('Node is not mistaken for a Worker', () => {
  withUserAgent('Node.js/22', () => {
    assert.equal(isCloudflareWorkers(), false)
  })
})

test('a near-miss user agent does not switch the driver', () => {
  withUserAgent('Cloudflare-Workers/1.0 (test)', () => {
    assert.equal(isCloudflareWorkers(), false, 'the match is exact on purpose, not a prefix test')
  })
})

test('no navigator at all is not a Worker', () => {
  delete (globalThis as any).navigator
  try {
    assert.equal(isCloudflareWorkers(), false)
  } finally {
    ;(globalThis as any).navigator = original
  }
})
