import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { SCHEMA_SQL } from '../src/db/schemaText.js'

/**
 * migrate() used to read schema.sql from disk, which a Cloudflare Worker cannot do. It is now a
 * generated module, so the two copies can drift. This test is the thing that stops that: if the
 * SQL changes without regenerating, the build fails here rather than in production.
 */
const onDisk = readFileSync(new URL('../src/db/schema.sql', import.meta.url), 'utf8')

test('the generated schema matches schema.sql exactly', () => {
  assert.equal(
    SCHEMA_SQL,
    onDisk,
    'src/db/schemaText.ts is stale: run `npm run gen:schema` and commit the result'
  )
})

test('the generated schema is non-empty and looks like DDL', () => {
  assert.ok(SCHEMA_SQL.length > 1000, 'the schema should not be a stub')
  assert.match(SCHEMA_SQL, /CREATE TABLE/i)
})

test('the schema is a plain string, so it survives bundling into a Worker', () => {
  assert.equal(typeof SCHEMA_SQL, 'string')
  assert.equal(SCHEMA_SQL.includes('\\u0000'), false)
})
