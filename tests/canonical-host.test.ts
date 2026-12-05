import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * www.thirdeyeai.fs.kg is the canonical public address. The bare apex cannot be served by
 * Cloudflare Pages at all (it needs a CNAME, and SEUS cannot create one on fs.kg), so a stray
 * https://thirdeyeai.fs.kg anywhere in the code sends a visitor to a host that answers with a
 * certificate warning. This test is the guard against that creeping back in.
 */
const CANONICAL = 'https://www.thirdeyeai.fs.kg'
// A RegExp, not a plain substring: CodeQL rightly flags `.includes("https://host")` as an unsafe
// URL check, because such a substring can sit anywhere inside a longer host. Matching the literal
// with a boundary is both what this test means and what the scanner wants to see.
const BARE_PATTERN = /https:\/\/thirdeyeai\.fs\.kg(?:[^a-z0-9.-]|$)/
const root = new URL('..', import.meta.url).pathname

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (/\.(ts|tsx|html)$/.test(name)) out.push(p)
  }
  return out
}

test('no source file points at the bare apex over https', () => {
  const offenders = walk(join(root, 'src'))
    .concat(walk(join(root, 'web')))
    .filter((f) => BARE_PATTERN.test(readFileSync(f, 'utf8')))
    .map((f) => f.replace(root, ''))
  assert.deepEqual(offenders, [], `these files still use the bare apex; use ${CANONICAL}`)
})

test('the canonical host is what the public pages advertise', () => {
  const publicTs = readFileSync(join(root, 'src/routes/public.ts'), 'utf8')
  assert.ok(publicTs.includes(`const SITE = '${CANONICAL}'`), 'public.ts SITE must be the canonical host')
})

test('open graph and twitter cards point at the canonical host', () => {
  const html = readFileSync(join(root, 'web/index.html'), 'utf8')
  assert.ok(html.includes(`content="${CANONICAL}/"`), 'og:url must be canonical')
  assert.ok(html.includes(`content="${CANONICAL}/og.png"`), 'og:image must be canonical')
})

test('the Pages proxy forwards the Hono-owned paths to the Worker', () => {
  const fn = readFileSync(join(root, 'functions/[[path]].ts'), 'utf8')
  assert.ok(fn.includes('WORKER_ORIGIN'), 'the proxy must name a Worker origin')
  // The API is the surface that silently broke: Pages answered it with the SPA shell and a 200.
  assert.match(fn, /api\\\//, 'the proxy must match /api/ paths')
  assert.ok(fn.includes('ASSETS.fetch'), 'non-Hono paths must fall through to static assets')
})
