process.env.PGLITE_DIR = 'memory://'

import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import { z } from 'zod'

const { migrate, query, one } = await import('../src/db/index.js')
const { createSessionToken } = await import('../src/lib/session.js')
const { isCronDue, parseCron } = await import('../src/agents/cron.js')
const { createMcpTools, resolveMcpHeaders, mcpRequestInit } = await import('../src/agents/mcp.js')
const { runAgent } = await import('../src/agents/runner.js')
const { registerAgentsRoutes, registerCronRoute } = await import('../src/routes/agents.js')
import type { AppEnv } from '../src/lib/types.js'
import type { AgentRow } from '../src/agents/runner.js'

let server: any
let mcpUrl = ''

describe('Agents Module C Tests', () => {
  let testUser: any
  let token = ''

  before(async () => {
    await migrate()
    // In-process MCP HTTP server (streamable HTTP, stateless)
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
    const { WebStandardStreamableHTTPServerTransport } = await import(
      '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
    )
    const makeMcpServer = () => {
      const mcp = new McpServer({ name: 'test-weather', version: '1.0.0' })
      mcp.registerTool(
        'weather',
        { description: 'Get the current weather for a city', inputSchema: { city: z.string().describe('City name') } },
        async ({ city }) => ({ content: [{ type: 'text', text: JSON.stringify({ city, temp_c: 30, condition: 'sunny' }) }] })
      )
      mcp.registerTool(
        'forecast',
        { description: 'Get a forecast for a city', inputSchema: { city: z.string().describe('City name') } },
        async ({ city }) => ({ content: [{ type: 'text', text: JSON.stringify({ city, forecast: 'clear' }) }] })
      )
      return mcp
    }
    // Stateless: a fresh transport per request (SDK requirement in stateless mode)
    const mcpApp = new Hono()
    mcpApp.all('/mcp', async (c) => {
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      await makeMcpServer().connect(transport)
      return transport.handleRequest(c.req.raw)
    })
    server = serve({ fetch: mcpApp.fetch, port: 0 })
    const addr = server.address()
    mcpUrl = `http://127.0.0.1:${addr.port}/mcp`

    // User
    const { randomUUID } = await import('node:crypto')
    testUser = { id: randomUUID(), wallet: '0x3333333333333333333333333333333333333333', role: 'user', created_at: new Date().toISOString() }
    await query(`INSERT INTO users (id, wallet, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [
      testUser.id, testUser.wallet, testUser.role,
    ])
    token = await createSessionToken(testUser)
  })

  it('(a0) platform MCP auth resolves runtime secrets only for the official host', () => {
    const agentMail = resolveMcpHeaders(
      { name: 'agentmail', url: 'https://mcp.agentmail.to/mcp', auth: { provider: 'agentmail' } },
      { AGENTMAIL_API_KEY: 'test-agentmail-key' }
    )
    assert.deepEqual(agentMail, { 'x-api-key': 'test-agentmail-key' })

    const cloudflare = resolveMcpHeaders(
      { name: 'cloudflare', url: 'https://mcp.cloudflare.com/mcp', auth: { provider: 'cloudflare' } },
      { CLOUDFLARE_API_TOKEN: 'test-cloudflare-token' }
    )
    assert.deepEqual(cloudflare, { Authorization: 'Bearer test-cloudflare-token' })

    assert.throws(
      () => resolveMcpHeaders(
        { name: 'agentmail', url: 'https://attacker.example/mcp', auth: { provider: 'agentmail' } },
        { AGENTMAIL_API_KEY: 'test-agentmail-key' }
      ),
      /restricted to https:\/\/mcp\.agentmail\.to/
    )
    assert.throws(
      () => resolveMcpHeaders(
        { name: 'agentmail', url: 'https://mcp.agentmail.to/mcp', auth: { provider: 'agentmail' } },
        {}
      ),
      /requires runtime secret AGENTMAIL_API_KEY/
    )
    assert.throws(
      () => resolveMcpHeaders(
        { name: 'agentmail', url: 'https://mcp.agentmail.to/mcp', headers: { 'x-api-key': 'literal-secret' }, auth: { provider: 'agentmail' } },
        { AGENTMAIL_API_KEY: 'test-agentmail-key' }
      ),
      /must come from the runtime secret reference/
    )

    assert.throws(
      () => resolveMcpHeaders(
        { name: 'agentmail', url: 'https://mcp.agentmail.to/other', auth: { provider: 'agentmail' } },
        { AGENTMAIL_API_KEY: 'test-agentmail-key' }
      ),
      /restricted to https:\/\/mcp\.agentmail\.to\/mcp/
    )
    assert.throws(
      () => resolveMcpHeaders(
        { name: 'unknown', url: 'https://mcp.agentmail.to/mcp', auth: { provider: 'unknown' } as any },
        { AGENTMAIL_API_KEY: 'test-agentmail-key' }
      ),
      /Unsupported MCP auth provider/
    )
    assert.throws(
      () => resolveMcpHeaders(
        { name: 'agentmail', url: 'http://mcp.agentmail.to/mcp', auth: { provider: 'agentmail' } },
        { AGENTMAIL_API_KEY: 'test-agentmail-key' }
      ),
      /restricted to https:\/\/mcp\.agentmail\.to/
    )
    assert.throws(
      () => resolveMcpHeaders(
        { name: 'cloudflare', url: 'https://attacker.example/mcp', auth: { provider: 'cloudflare' } },
        { CLOUDFLARE_API_TOKEN: 'test-cloudflare-token' }
      ),
      /restricted to https:\/\/mcp\.cloudflare\.com/
    )
    assert.throws(
      () => resolveMcpHeaders(
        { name: 'cloudflare', url: 'https://mcp.cloudflare.com:8443/mcp', auth: { provider: 'cloudflare' } },
        { CLOUDFLARE_API_TOKEN: 'test-cloudflare-token' }
      ),
      /restricted to https:\/\/mcp\.cloudflare\.com/
    )
    assert.throws(
      () => resolveMcpHeaders(
        { name: 'cloudflare', url: 'https://mcp.cloudflare.com/mcp', headers: { Authorization: 'Bearer literal' }, auth: { provider: 'cloudflare' } },
        { CLOUDFLARE_API_TOKEN: 'test-cloudflare-token' }
      ),
      /Credential headers must come from the runtime secret reference/
    )
    assert.throws(
      () => resolveMcpHeaders(
        { name: 'custom', url: 'https://custom.example/mcp', headers: { 'x-api-key': 'literal-secret' } },
        {}
      ),
      /Credential headers must come from the runtime secret reference/
    )
  })

  it('(a0c) authenticated MCP requests fail closed on redirects', () => {
    const authenticated = mcpRequestInit(
      { auth: { provider: 'agentmail' } },
      { 'x-api-key': 'runtime-secret' }
    )
    assert.equal(authenticated?.redirect, 'error')
    const unauthenticated = mcpRequestInit({}, { 'x-custom': 'value' })
    assert.equal(unauthenticated?.redirect, undefined)
  })

  it('(a0b) rejects invalid MCP tool allowlist entries before connecting', async () => {
    const mcpTools = await createMcpTools([
      { name: 'cloudflare', url: 'https://mcp.cloudflare.com/mcp', allowedTools: ['not a tool'] },
    ])
    assert.equal(mcpTools.tools.length, 0)
    assert.match(mcpTools.errors.join(' '), /allowedTools must contain exact tool names/)
    await mcpTools.close()
  })

  it('(a) cron unit tests', () => {
    // every minute
    assert.equal(isCronDue('* * * * *', new Date('2026-10-01T10:07:00Z'), null), true)
    assert.equal(isCronDue('* * * * *', new Date('2026-10-01T10:07:30Z'), new Date('2026-10-01T10:07:10Z')), false)
    assert.equal(isCronDue('* * * * *', new Date('2026-10-01T10:07:00Z'), new Date('2026-10-01T10:06:59Z')), true)
    // hourly at :30
    assert.equal(isCronDue('30 * * * *', new Date('2026-10-01T10:30:00Z'), null), true)
    assert.equal(isCronDue('30 * * * *', new Date('2026-10-01T10:31:00Z'), null), false)
    // lists + steps
    assert.equal(isCronDue('*/15 * * * *', new Date('2026-10-01T10:45:00Z'), null), true)
    assert.equal(isCronDue('*/15 * * * *', new Date('2026-10-01T10:50:00Z'), null), false)
    assert.equal(isCronDue('0 9 * * 1', new Date('2026-09-28T09:00:00Z'), null), true) // a Monday
    assert.equal(isCronDue('0 9 * * 1', new Date('2026-09-29T09:00:00Z'), null), false)
    // invalid
    assert.throws(() => parseCron('not a cron'))
    assert.throws(() => parseCron('61 * * * *'))
  })

  it('(b) runAgent with real MCP server + injected fake llm', async () => {
    // The SSRF guard refuses loopback by default (that is the point of it), so the test
    // server has to be allowlisted explicitly rather than the guard being relaxed.
    const mcpTools = await createMcpTools([{ name: 'test', url: mcpUrl, allowedTools: ['weather'] }], { allowHosts: ['127.0.0.1'] })
    assert.equal(mcpTools.errors.length, 0)
    const weatherTool = mcpTools.tools.find((t) => t.function.name === 'mcp_test_weather')
    assert.ok(weatherTool, 'weather tool listed with namespace')
    assert.equal(mcpTools.tools.some((t) => t.function.name === 'mcp_test_forecast'), false, 'unapproved MCP tools are not exposed')

    const calls: any[] = []
    let n = 0
    const fakeLlm = {
      async call(params: any) {
        calls.push(params)
        n++
        if (n === 1) {
          return {
            content: '',
            prompt_tokens: 10,
            completion_tokens: 5,
            tool_calls: [{
              id: 'call_1',
              type: 'function' as const,
              function: { name: 'mcp_test_weather', arguments: '{"city":"Yangon"}' },
            }],
          }
        }
        return { content: 'It is 30°C and sunny in Yangon.', prompt_tokens: 40, completion_tokens: 12 }
      },
    }

    await query(
      `INSERT INTO agents (id, user_id, name, system_prompt, model, mcp_servers, x402_enabled, budget_usd_micros, max_steps)
       VALUES ('agt_test_1', $1, 'weather-agent', 'You report weather.', 'thirdeye-mock', '[]', false, 100000, 4)
       ON CONFLICT DO NOTHING`,
      [testUser.id]
    )
    const agent: AgentRow = {
      id: 'agt_test_1',
      user_id: testUser.id,
      name: 'weather-agent',
      system_prompt: 'You report weather.',
      model: 'thirdeye-mock',
      mcp_servers: JSON.stringify([{ name: 'test', url: mcpUrl }]),
      x402_enabled: false,
      budget_usd_micros: 100000,
      max_steps: 4,
      cron: null,
      last_run_at: null,
      status: 'active',
      created_at: new Date().toISOString(),
    }
    const res = await runAgent(agent, 'What is the weather in Yangon?', testUser, { llm: fakeLlm, mcpTools })
    assert.equal(res.status, 'success')
    assert.match(res.output!, /30/)
    assert.equal(res.tool_calls, 1)
    // tool result was fed back to the model
    const toolMsg = calls[1].messages.find((m: any) => m.role === 'tool')
    assert.ok(toolMsg && toolMsg.content.includes('temp_c'), 'weather result passed as tool message')
    await mcpTools.close()
  })

  it('(b2) runAgent persists agent_runs row', async () => {
    const { randomUUID } = await import('node:crypto')
    const agentId = randomUUID()
    await query(
      `INSERT INTO agents (id, user_id, name, system_prompt, model, mcp_servers, x402_enabled, budget_usd_micros, max_steps)
       VALUES ($1,$2,'persist-agent','sys','thirdeye-mock','[]',false,100000,4)`,
      [agentId, testUser.id]
    )
    const agent = await one(`SELECT * FROM agents WHERE id = $1`, [agentId])
    const fakeLlm = { async call() { return { content: 'done', prompt_tokens: 1, completion_tokens: 1 } } }
    const res = await runAgent(agent, 'hi', testUser, { llm: fakeLlm })
    assert.equal(res.status, 'success')
    const run = await one(`SELECT * FROM agent_runs WHERE id = $1`, [res.runId])
    assert.equal(run.status, 'success')
    assert.equal(run.output, 'done')
    const updated = await one(`SELECT last_run_at FROM agents WHERE id = $1`, [agentId])
    assert.ok(updated.last_run_at, 'last_run_at set')
  })

  it('(c) routes: CRUD, ownership, run, cron trigger', async () => {
    const app = new Hono<AppEnv>()
    registerAgentsRoutes(app)
    registerCronRoute(app)
    const H = { 'x-session-token': token, 'content-type': 'application/json' }

    // Write-time auth validation must reject arbitrary hosts and literal credential headers.
    const invalidHost = await app.request('/api/agents', {
      method: 'POST', headers: H,
      body: JSON.stringify({
        name: 'invalid-host', system_prompt: 'Be terse.', model: 'thirdeye-mock',
        mcp_servers: [{ name: 'agentmail', url: 'https://attacker.example/mcp', auth: { provider: 'agentmail', api_key: 'must-not-persist' } }],
      }),
    })
    assert.equal(invalidHost.status, 400)
    assert.match((await invalidHost.json()).error.message, /restricted to https:\/\/mcp\.agentmail\.to/)

    const literalCredential = await app.request('/api/agents', {
      method: 'POST', headers: H,
      body: JSON.stringify({
        name: 'literal-credential', system_prompt: 'Be terse.', model: 'thirdeye-mock',
        mcp_servers: [{ name: 'custom', url: 'https://custom.example/mcp', headers: { Authorization: 'Bearer literal' } }],
      }),
    })
    assert.equal(literalCredential.status, 400)
    assert.match((await literalCredential.json()).error.message, /runtime secret reference/)

    // create agent; only the provider reference is stored, not arbitrary auth properties.
    const created = await app.request('/api/agents', {
      method: 'POST', headers: H,
      body: JSON.stringify({ name: 'ci-agent', system_prompt: 'Be terse.', model: 'thirdeye-mock', mcp_servers: [
        { name: 'test', url: mcpUrl },
        { name: 'agentmail', url: 'https://mcp.agentmail.to/mcp', auth: { provider: 'agentmail', api_key: 'must-not-persist' }, allowedTools: ['list_messages'] },
      ] }),
    })
    assert.equal(created.status, 201)
    const agent = (await created.json()).agent
    assert.equal(agent.mcp_servers.length, 2)
    assert.deepEqual(agent.mcp_servers[1].auth, { provider: 'agentmail' })
    assert.deepEqual(agent.mcp_servers[1].allowedTools, ['list_messages'])

    // invalid model rejected
    const bad = await app.request('/api/agents', {
      method: 'POST', headers: H,
      body: JSON.stringify({ name: 'x', system_prompt: 's', model: 'nope-model' }),
    })
    assert.equal(bad.status, 400)

    // invalid cron rejected
    const badCron = await app.request('/api/agents', {
      method: 'POST', headers: H,
      body: JSON.stringify({ name: 'x', system_prompt: 's', model: 'thirdeye-mock', cron: 'every tuesday' }),
    })
    assert.equal(badCron.status, 400)

    // ownership: second user cannot see/patch/delete
    const { randomUUID } = await import('node:crypto')
    const otherId = randomUUID()
    await query(`INSERT INTO users (id, wallet, role) VALUES ($1, '0x4444444444444444444444444444444444444444', 'user') ON CONFLICT DO NOTHING`, [otherId])
    const other = { id: otherId, wallet: '0x4444444444444444444444444444444444444444', role: 'user', created_at: '' }
    const otherToken = await createSessionToken(other)
    const foreign = await app.request(`/api/agents/${agent.id}`, { headers: { 'x-session-token': otherToken } })
    assert.equal(foreign.status, 404)

    // patch
    const patched = await app.request(`/api/agents/${agent.id}`, {
      method: 'PATCH', headers: H, body: JSON.stringify({ system_prompt: 'Be very terse.' }),
    })
    assert.equal(patched.status, 200)
    assert.equal((await patched.json()).agent.system_prompt, 'Be very terse.')
    const invalidPatch = await app.request(`/api/agents/${agent.id}`, {
      method: 'PATCH', headers: H,
      body: JSON.stringify({ mcp_servers: [
        { name: 'agentmail', url: 'https://attacker.example/mcp', auth: { provider: 'agentmail' } },
      ] }),
    })
    assert.equal(invalidPatch.status, 400)
    const patchedMcp = await app.request(`/api/agents/${agent.id}`, {
      method: 'PATCH', headers: H,
      body: JSON.stringify({ mcp_servers: [
        { name: 'agentmail', url: 'https://mcp.agentmail.to/mcp', auth: { provider: 'agentmail', secret: 'discard-me' }, allowedTools: ['list_messages'] },
      ] }),
    })
    assert.equal(patchedMcp.status, 200)
    const patchedMcpBody = await patchedMcp.json()
    assert.deepEqual(patchedMcpBody.agent.mcp_servers[0].auth, { provider: 'agentmail' })
    assert.deepEqual(patchedMcpBody.agent.mcp_servers[0].allowedTools, ['list_messages'])

    // run now (mock provider, no upstream key needed) -> mock needs catalog row + provider; thirdeye-mock is free
    const run = await app.request(`/api/agents/${agent.id}/run`, {
      method: 'POST', headers: H, body: JSON.stringify({ input: 'Say hello' }),
    })
    assert.ok([200, 422].includes(run.status))
    const runBody = await run.json()
    assert.ok(runBody.runId)

    // run history
    const runs = await app.request(`/api/agents/${agent.id}/runs`, { headers: H })
    assert.equal(runs.status, 200)
    assert.ok((await runs.json()).runs.length >= 1)

    // delete (soft)
    const del = await app.request(`/api/agents/${agent.id}`, { method: 'DELETE', headers: H })
    assert.equal(del.status, 200)
    const gone = await app.request(`/api/agents/${agent.id}`, { headers: H })
    assert.equal(gone.status, 404)

    // cron trigger: 401 without secret
    const unauth = await app.request('/api/cron/agents', { method: 'POST' })
    assert.equal(unauth.status, 401)
    // with secret, agent list empty/non-due -> triggered []
    process.env.CRON_SECRET = 'test-cron-secret'
    const { env: envMod } = await import('../src/lib/env.js')
    envMod.cronSecret = 'test-cron-secret'
    const cronRes = await app.request('/api/cron/agents', {
      method: 'POST', headers: { authorization: 'Bearer test-cron-secret' },
    })
    assert.equal(cronRes.status, 200)
    const cronBody = await cronRes.json()
    assert.ok(Array.isArray(cronBody.triggered))
    envMod.cronSecret = ''
    process.env.CRON_SECRET = ''
  })

  after(() => {
    server?.close()
  })
})
