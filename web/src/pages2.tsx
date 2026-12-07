import React, { useEffect, useState, useCallback, useRef } from 'react'
import { api, fmtUsd, fmtDate, toast } from './wallet'

type AgentRow = {
  id: string; name: string; system_prompt: string; model: string
  mcp_servers: { name: string; url: string }[]
  x402_enabled: boolean; budget_usd_micros: number; max_steps: number
  cron: string | null; last_run_at: string | null; status: string; created_at: string
}
type RunRow = { id: string; status: string; input: string; output: string | null; tool_calls: number; spend_usd_micros: number; error: string | null; created_at: string }
type ModelRow = { model: string; provider: string; price_in_1m_usd_micros: number; price_out_1m_usd_micros: number }

/* ---------------- agents ---------------- */
type Draft = {
  system_prompt: string; model: string; budget_usd: string; max_steps: string
  cron: string; status: string; x402: boolean; sellers: string; cap_usd: string
  mcp: { name: string; url: string; headers: string }[]
}

function draftFrom(a: AgentRow): Draft {
  const cap = (a as any).x402_max_per_call_usd_micros ?? 20000
  const sellers = (a as any).x402_allowed_sellers ?? []
  return {
    system_prompt: a.system_prompt || '',
    model: a.model,
    budget_usd: (Number(a.budget_usd_micros) / 1e6).toFixed(4),
    max_steps: String(a.max_steps),
    cron: a.cron || '',
    status: a.status || 'active',
    x402: !!a.x402_enabled,
    sellers: (Array.isArray(sellers) ? sellers : []).join(', '),
    cap_usd: (Number(cap) / 1e6).toFixed(4),
    mcp: (a.mcp_servers || []).map((m: any) => ({
      name: m.name || '',
      url: m.url || '',
      headers: m.headers ? JSON.stringify(m.headers, null, 0) : '',
    })),
  }
}
const emptyForm = {
  name: '', system_prompt: '', model: '', budget_usd_micros: '100000',
  max_steps: '8', cron: '', x402: false,
  mcp: [{ name: '', url: '' }],
}

function Agents() {
  const [agents, setAgents] = useState<AgentRow[]>([])
  const [models, setModels] = useState<ModelRow[]>([])
  const [form, setForm] = useState(emptyForm)
  const nameRef = useRef<HTMLInputElement | null>(null)
  const [busy, setBusy] = useState(false)
  const [runsFor, setRunsFor] = useState<string | null>(null)
  const [runs, setRuns] = useState<RunRow[]>([])
  const [runResult, setRunResult] = useState<{ output: string | null; error: string | null; tool_calls: number; spend_usd_micros: number } | null>(null)
  const [runInput, setRunInput] = useState('')
  const [runBusy, setRunBusy] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saveBusy, setSaveBusy] = useState(false)

  const load = useCallback(() => {
    api('/api/agents').then((r) => setAgents(r.agents)).catch(() => {})
    api('/api/models').then((r) => setModels(r.models)).catch(() => {})
  }, [])
  useEffect(load, [load])

  const create = async () => {
    // An autofilled field looks filled while React state is still empty, so read the DOM value too.
    const name = (nameRef.current?.value ?? form.name).trim()
    if (!name) { toast('Name the agent first', 'error'); return }
    if (!form.model) { toast('Pick a model first', 'error'); return }
    setBusy(true)
    try {
      const mcp = form.mcp.filter((m) => m.name && m.url)
      await api('/api/agents', {
        method: 'POST',
        body: JSON.stringify({
          name,
          system_prompt: form.system_prompt || 'You are a helpful assistant.',
          model: form.model,
          mcp_servers: mcp,
          budget_usd_micros: Number(form.budget_usd_micros),
          max_steps: Number(form.max_steps),
          cron: form.cron.trim() || null,
          x402_enabled: form.x402,
        }),
      })
      toast('Agent created')
      setForm(emptyForm)
      load()
    } catch (e: any) { toast(e.message, 'error') } finally { setBusy(false) }
  }

  const del = async (id: string) => {
    try { await api('/api/agents/' + id, { method: 'DELETE' }); toast('Agent deleted'); load() } catch (e: any) { toast(e.message, 'error') }
  }

  const runNow = async (a: AgentRow) => {
    setRunsFor(a.id); setRunResult(null); setRunInput('')
    api('/api/agents/' + a.id + '/runs').then((r) => setRuns(r.runs)).catch(() => setRuns([]))
  }

  const doRun = async (a: AgentRow) => {
    setRunBusy(true)
    try {
      const r = await api('/api/agents/' + a.id + '/run', { method: 'POST', body: JSON.stringify({ input: runInput }) })
      setRunResult(r)
      if (r.status === 'success') toast('Run complete')
      else toast(r.error || 'Run failed', 'error')
      api('/api/agents/' + a.id + '/runs').then((rr) => setRuns(rr.runs)).catch(() => {})
    } catch (e: any) {
      setRunResult({ output: null, error: e.message, tool_calls: 0, spend_usd_micros: 0 })
      toast(e.message, 'error')
    } finally { setRunBusy(false) }
  }

  const setMcp = (i: number, patch: Partial<{ name: string; url: string }>) => {
    setForm((f) => ({ ...f, mcp: f.mcp.map((m, j) => (j === i ? { ...m, ...patch } : m)) }))
  }

  const startEdit = (a: AgentRow) => { setEditing(a.id); setDraft(draftFrom(a)) }
  const pat = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d))
  const setDraftMcp = (i: number, patch: Partial<{ name: string; url: string; headers: string }>) =>
    setDraft((d) => (d ? { ...d, mcp: d.mcp.map((m, j) => (j === i ? { ...m, ...patch } : m)) } : d))

  const saveEdit = async (a: AgentRow) => {
    if (!draft) return
    setSaveBusy(true)
    try {
      // Only fields the PATCH route accepts, and only when they actually changed, so a
      // stale draft never quietly rewrites something the user did not touch.
      const body: any = {}
      if (draft.system_prompt !== a.system_prompt) body.system_prompt = draft.system_prompt
      if (draft.model !== a.model) body.model = draft.model
      const budgetMicros = Math.round(Number(draft.budget_usd) * 1e6)
      if (budgetMicros !== Number(a.budget_usd_micros)) body.budget_usd_micros = budgetMicros
      if (Number(draft.max_steps) !== Number(a.max_steps)) body.max_steps = Number(draft.max_steps)
      const cronNext = draft.cron.trim() || null
      if (cronNext !== (a.cron || null)) body.cron = cronNext
      if (draft.status !== a.status) body.status = draft.status
      if (draft.x402 !== !!a.x402_enabled) body.x402_enabled = draft.x402
      const sellers = draft.sellers.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)
      const prevSellers = ((a as any).x402_allowed_sellers || []) as string[]
      if (sellers.join(',') !== prevSellers.join(',')) body.x402_allowed_sellers = sellers
      const capMicros = Math.round(Number(draft.cap_usd) * 1e6)
      if (capMicros !== Number((a as any).x402_max_per_call_usd_micros ?? 20000)) body.x402_max_per_call_usd_micros = capMicros
      const mcp = draft.mcp.filter((m) => m.name && m.url).map((m) => {
        const out: any = { name: m.name.trim(), url: m.url.trim() }
        if (m.headers.trim()) {
          try { out.headers = JSON.parse(m.headers) } catch { throw new Error('Headers for ' + m.name + ' must be valid JSON') }
        }
        return out
      })
      if (JSON.stringify(mcp) !== JSON.stringify((a.mcp_servers || []).map((m: any) => {
        const o: any = { name: m.name, url: m.url }; if (m.headers) o.headers = m.headers; return o
      }))) body.mcp_servers = mcp

      if (Object.keys(body).length === 0) { toast('No changes'); setSaveBusy(false); return }
      await api('/api/agents/' + a.id, { method: 'PATCH', body: JSON.stringify(body) })
      toast('Agent updated')
      setEditing(null); setDraft(null); load()
    } catch (e: any) { toast(e.message, 'error') } finally { setSaveBusy(false) }
  }

  return (
    <div>
      <div className="card">
        <h2>Create agent</h2>
        <div className="row">
          <div><label>Name</label><input ref={nameRef} value={form.name} placeholder="market-watcher" onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
          <div>
            <label>Model</label>
            <select value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })}>
              <option value="">Select…</option>
              {models.map((m) => <option key={m.model} value={m.model}>{m.model}</option>)}
            </select>
          </div>
        </div>
        <label>System prompt</label>
        <textarea rows={3} value={form.system_prompt} placeholder="You are an autonomous market research agent…" onChange={(e) => setForm({ ...form, system_prompt: e.target.value })} />
        <div className="row">
          <div><label>Budget per run (USD micros)</label><input value={form.budget_usd_micros} onChange={(e) => setForm({ ...form, budget_usd_micros: e.target.value })} /></div>
          <div><label>Max steps</label><input value={form.max_steps} onChange={(e) => setForm({ ...form, max_steps: e.target.value })} /></div>
          <div><label>Cron (optional, 5-field)</label><input value={form.cron} placeholder="*/30 * * * *" onChange={(e) => setForm({ ...form, cron: e.target.value })} /></div>
        </div>
        <label>MCP servers (streamable HTTP)</label>
        {form.mcp.map((m, i) => (
          <div className="row" key={i} style={{ marginBottom: 8 }}>
            <div><input value={m.name} placeholder="name" onChange={(e) => setMcp(i, { name: e.target.value })} /></div>
            <div style={{ flex: 2 }}><input value={m.url} className="mono" placeholder="https://example.com/mcp" onChange={(e) => setMcp(i, { url: e.target.value })} /></div>
            <div style={{ flex: '0 0 auto' }}>
              <button className="ghost small-btn" onClick={() => setForm((f) => ({ ...f, mcp: f.mcp.filter((_, j) => j !== i) }))}>×</button>
            </div>
          </div>
        ))}
        {form.mcp.length < 5 && (
          <button className="ghost small-btn" style={{ marginBottom: 12 }} onClick={() => setForm((f) => ({ ...f, mcp: [...f.mcp, { name: '', url: '' }] }))}>+ Add MCP server</button>
        )}
        <div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input style={{ width: 'auto' }} type="checkbox" checked={form.x402} onChange={(e) => setForm({ ...form, x402: e.target.checked })} />
            Enable x402 pay-per-call (agent gets the http_fetch tool and pays 402-gated APIs in USDC)
          </label>
        </div>
        <div style={{ marginTop: 14 }}>
          <button onClick={create} disabled={busy}>Create agent</button>
          <span className="muted small" style={{ marginLeft: 10 }}>
            {busy ? 'Creating…' : !form.name.trim() ? 'Name the agent first.' : !form.model ? 'Pick a model first.' : ''}
          </span>
        </div>
      </div>

      <div className="card">
        <h2>Your agents</h2>
        {agents.length === 0 ? <p className="muted small">No agents yet.</p> : agents.map((a) => (
          <div key={a.id} style={{ borderBottom: '1px solid var(--border)', padding: '14px 0' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <strong>{a.name}</strong>
              <span className="pill">{a.model}</span>
              {a.x402_enabled && <span className="pill on">x402</span>}
              {a.cron && <span className="pill">{a.cron}</span>}
              {a.mcp_servers.length > 0 && <span className="pill">{a.mcp_servers.length} MCP</span>}
              <span style={{ flex: 1 }} />
              <button className="ghost small-btn" onClick={() => (editing === a.id ? (setEditing(null), setDraft(null)) : startEdit(a))}>{editing === a.id ? 'Close' : 'Edit'}</button>
              <button className="ghost small-btn" onClick={() => runNow(a)}>Run now</button>
              <button className="danger-btn small-btn" onClick={() => del(a.id)}>Delete</button>
            </div>
            {runsFor === a.id && (
              <div style={{ marginTop: 12 }}>
                <div className="row">
                  <div style={{ flex: 2 }}><label>Input</label><input value={runInput} placeholder="What should the agent do?" onChange={(e) => setRunInput(e.target.value)} /></div>
                  <div style={{ flex: '0 0 auto', alignSelf: 'end' }}><button disabled={runBusy || !runInput} onClick={() => doRun(a)}>{runBusy ? 'Running…' : 'Run'}</button></div>
                </div>
                {runResult && (
                  <div className="run-box">
                    {runResult.output && <div>{runResult.output}</div>}
                    {runResult.error && <div className="danger">{runResult.error}</div>}
                    <div className="muted small" style={{ marginTop: 8 }}>
                      tool calls: {runResult.tool_calls} · spend: {fmtUsd(runResult.spend_usd_micros)}
                    </div>
                  </div>
                )}
                {runs.length > 0 && (
                  <table style={{ marginTop: 12 }}>
                    <thead><tr><th>When</th><th>Status</th><th>Input</th><th>Tools</th><th style={{ textAlign: 'right' }}>Spend</th></tr></thead>
                    <tbody>
                      {runs.map((r) => (
                        <tr key={r.id}>
                          <td className="muted">{fmtDate(r.created_at)}</td>
                          <td><span className={'pill ' + (r.status === 'success' ? 'on' : 'err')}>{r.status}</span></td>
                          <td className="muted" style={{ maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.input}</td>
                          <td>{r.tool_calls}</td>
                          <td style={{ textAlign: 'right' }}>{fmtUsd(r.spend_usd_micros)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}
            {editing === a.id && draft && (
              <div className="run-box" style={{ marginTop: 12 }}>
                <div className="row">
                  <div style={{ flex: 2 }}>
                    <label>Model</label>
                    <select value={draft.model} onChange={(e) => pat({ model: e.target.value })}>
                      {models.map((m) => <option key={m.model} value={m.model}>{m.model}</option>)}
                    </select>
                  </div>
                  <div><label>Status</label>
                    <select value={draft.status} onChange={(e) => pat({ status: e.target.value })}>
                      <option value="active">active</option>
                      <option value="paused">paused</option>
                    </select>
                  </div>
                </div>
                <label>System prompt</label>
                <textarea rows={3} value={draft.system_prompt} onChange={(e) => pat({ system_prompt: e.target.value })} />
                <div className="row">
                  <div><label>Budget per run (USD)</label><input value={draft.budget_usd} onChange={(e) => pat({ budget_usd: e.target.value })} /></div>
                  <div><label>Max steps (1-20)</label><input value={draft.max_steps} onChange={(e) => pat({ max_steps: e.target.value })} /></div>
                  <div><label>Cron (blank = manual)</label><input value={draft.cron} placeholder="*/30 * * * *" onChange={(e) => pat({ cron: e.target.value })} /></div>
                </div>
                <label>MCP servers</label>
                {draft.mcp.length === 0 && <p className="muted small">None attached.</p>}
                {draft.mcp.map((m, i) => (
                  <div key={i} style={{ marginBottom: 8 }}>
                    <div className="row">
                      <div><input value={m.name} placeholder="name" onChange={(e) => setDraftMcp(i, { name: e.target.value })} /></div>
                      <div style={{ flex: 2 }}><input value={m.url} className="mono" placeholder="https://example.com/mcp" onChange={(e) => setDraftMcp(i, { url: e.target.value })} /></div>
                      <div style={{ flex: '0 0 auto' }}><button className="ghost small-btn" onClick={() => setDraft({ ...draft, mcp: draft.mcp.filter((_, j) => j !== i) })}>x</button></div>
                    </div>
                    <input className="mono" value={m.headers} placeholder='headers JSON, e.g. {"Authorization":"Bearer ..."}' onChange={(e) => setDraftMcp(i, { headers: e.target.value })} />
                  </div>
                ))}
                {draft.mcp.length < 5 && (
                  <button className="ghost small-btn" style={{ marginBottom: 12 }} onClick={() => setDraft({ ...draft, mcp: [...draft.mcp, { name: '', url: '', headers: '' }] })}>+ Add MCP server</button>
                )}
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                  <input style={{ width: 'auto' }} type="checkbox" checked={draft.x402} onChange={(e) => pat({ x402: e.target.checked })} />
                  x402 pay-per-call enabled
                </label>
                <div className="row">
                  <div style={{ flex: 2 }}><label>Allowed sellers (comma separated hosts)</label><input className="mono" value={draft.sellers} placeholder="api.example.com, gateway.example.com" onChange={(e) => pat({ sellers: e.target.value })} /></div>
                  <div><label>Per-call cap (USD, max 1.00)</label><input value={draft.cap_usd} onChange={(e) => pat({ cap_usd: e.target.value })} /></div>
                </div>
                <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
                  <button disabled={saveBusy} onClick={() => saveEdit(a)}>{saveBusy ? 'Saving...' : 'Save changes'}</button>
                  <button className="ghost" onClick={() => { setEditing(null); setDraft(null) }}>Cancel</button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

/* ---------------- models ---------------- */
type CatalogRow = {
  model: string; provider: string; upstream_model: string; base_url: string | null
  price_in_1m_usd_micros: number; price_out_1m_usd_micros: number
  enabled: boolean; agent_count: number
}

type ModelDraft = { provider: string; price_in: string; price_out: string; upstream_model: string; base_url: string; enabled: boolean }

const emptyAddModel = { model: '', provider: 'openai', upstream_model: '', base_url: '', price_in: '', price_out: '' }

/** USD-per-1M text to micros, or null when the text is not a valid non-negative number. */
function parsePriceUsd(v: string): number | null {
  const trimmed = v.trim()
  if (!trimmed) return null
  const usd = Number(trimmed)
  if (!Number.isFinite(usd) || usd < 0) return null
  return Math.round(usd * 1e6)
}

function draftFromModel(m: CatalogRow): ModelDraft {
  return {
    provider: m.provider,
    price_in: String(m.price_in_1m_usd_micros / 1e6),
    price_out: String(m.price_out_1m_usd_micros / 1e6),
    upstream_model: m.upstream_model || '',
    base_url: m.base_url || '',
    enabled: m.enabled,
  }
}

const MODEL_PROVIDER_OPTIONS = ['openai', 'anthropic', 'openai-compatible', 'mock']

function Models({ user }: { user: { role: string } | null }) {
  const isAdmin = user?.role === 'admin'
  const [models, setModels] = useState<CatalogRow[]>([])
  const [busy, setBusy] = useState(false)
  const [showAdd, setShowAdd] = useState(false)
  const [add, setAdd] = useState(emptyAddModel)
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState<ModelDraft | null>(null)

  const load = useCallback(() => {
    if (isAdmin) {
      api('/api/admin/models').then((r) => setModels(r.models)).catch((e) => toast(String(e.message || e)))
    } else {
      api('/api/models').then((r) => setModels(r.models.map((m: any) => ({
        ...m, upstream_model: '', base_url: null, enabled: true, agent_count: 0,
      })))).catch(() => {})
    }
  }, [isAdmin])
  useEffect(() => { load() }, [load])

  async function createModel() {
    const priceIn = parsePriceUsd(add.price_in)
    const priceOut = parsePriceUsd(add.price_out)
    if (priceIn === null || priceOut === null) {
      toast('Input and output prices are required (non-negative numbers, USD per 1M tokens)')
      return
    }
    setBusy(true)
    try {
      await api('/api/admin/models', {
        method: 'POST',
        body: JSON.stringify({
          model: add.model,
          provider: add.provider,
          upstream_model: add.upstream_model || add.model,
          ...(add.base_url ? { base_url: add.base_url } : {}),
          price_in_1m_usd_micros: priceIn,
          price_out_1m_usd_micros: priceOut,
        }),
      })
      toast('Model added')
      setShowAdd(false); setAdd(emptyAddModel); load()
    } catch (e: any) { toast(String(e.message || e)) } finally { setBusy(false) }
  }

  async function saveEdit(m: CatalogRow) {
    if (!draft) return
    const priceIn = parsePriceUsd(draft.price_in)
    const priceOut = parsePriceUsd(draft.price_out)
    if (priceIn === null || priceOut === null) {
      toast('Prices must be non-negative numbers (USD per 1M tokens)')
      return
    }
    setBusy(true)
    try {
      await api(`/api/admin/models/${encodeURIComponent(m.model)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          provider: draft.provider,
          upstream_model: draft.upstream_model,
          base_url: draft.base_url || null,
          price_in_1m_usd_micros: priceIn,
          price_out_1m_usd_micros: priceOut,
          enabled: draft.enabled,
        }),
      })
      toast('Model updated')
      setEditing(null); setDraft(null); load()
    } catch (e: any) { toast(String(e.message || e)) } finally { setBusy(false) }
  }

  async function toggleEnabled(m: CatalogRow) {
    setBusy(true)
    try {
      await api(`/api/admin/models/${encodeURIComponent(m.model)}`, {
        method: 'PATCH', body: JSON.stringify({ enabled: !m.enabled }),
      })
      load()
    } catch (e: any) { toast(String(e.message || e)) } finally { setBusy(false) }
  }

  async function removeModel(m: CatalogRow) {
    if (!window.confirm(`Delete model ${m.model} from the catalog?`)) return
    setBusy(true)
    try {
      await api(`/api/admin/models/${encodeURIComponent(m.model)}`, { method: 'DELETE' })
      toast('Model deleted'); load()
    } catch (e: any) { toast(String(e.message || e)) } finally { setBusy(false) }
  }

  return (
    <div className="card">
      <h2>Model catalog</h2>
      <p className="muted small">Brokered calls are charged catalog price + platform margin. BYOK calls are metered at 2%.</p>
      {isAdmin && (
        <div style={{ marginBottom: 12 }}>
          {!showAdd ? (
            <button className="ghost" onClick={() => setShowAdd(true)}>+ Add model</button>
          ) : (
            <div style={{ border: '1px solid var(--line, #ddd)', borderRadius: 8, padding: 12 }}>
              <div className="row">
                <div style={{ flex: 2 }}><label>Model id</label><input className="mono" value={add.model} placeholder="gpt-4o-mini" onChange={(e) => setAdd({ ...add, model: e.target.value })} /></div>
                <div>
                  <label>Provider</label>
                  <select value={add.provider} onChange={(e) => setAdd({ ...add, provider: e.target.value })}>
                    <option value="openai">openai</option>
                    <option value="anthropic">anthropic</option>
                    <option value="openai-compatible">openai-compatible</option>
                    <option value="mock">mock</option>
                  </select>
                </div>
                <div style={{ flex: 2 }}><label>Upstream model</label><input className="mono" value={add.upstream_model} placeholder="defaults to model id" onChange={(e) => setAdd({ ...add, upstream_model: e.target.value })} /></div>
              </div>
              <div className="row">
                <div style={{ flex: 2 }}><label>Base URL (required for openai-compatible)</label><input className="mono" value={add.base_url} placeholder="https://api.groq.com/openai/v1" onChange={(e) => setAdd({ ...add, base_url: e.target.value })} /></div>
                <div><label>Input price (USD/1M)</label><input value={add.price_in} placeholder="0.15" onChange={(e) => setAdd({ ...add, price_in: e.target.value })} /></div>
                <div><label>Output price (USD/1M)</label><input value={add.price_out} placeholder="0.60" onChange={(e) => setAdd({ ...add, price_out: e.target.value })} /></div>
              </div>
              <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
                <button disabled={busy || !add.model} onClick={createModel}>{busy ? 'Saving...' : 'Add model'}</button>
                <button className="ghost" onClick={() => { setShowAdd(false); setAdd(emptyAddModel) }}>Cancel</button>
              </div>
            </div>
          )}
        </div>
      )}
      <table>
        <thead>
          <tr>
            <th>Model</th><th>Provider</th><th>Input price</th><th>Output price</th>
            {isAdmin && <th>Upstream</th>}
            {isAdmin && <th>Enabled</th>}
            {isAdmin && <th>Agents</th>}
            {isAdmin && <th></th>}
          </tr>
        </thead>
        <tbody>
          {models.map((m) => {
            const isEditing = isAdmin && editing === m.model
            return (
              <tr key={m.model} style={isAdmin && !m.enabled ? { opacity: 0.5 } : undefined}>
                <td className="mono">{m.model}</td>
                <td>
                  {isEditing && draft ? (
                    <select value={draft.provider} onChange={(e) => setDraft({ ...draft, provider: e.target.value })}>
                      {MODEL_PROVIDER_OPTIONS.map((p) => <option key={p} value={p}>{p}</option>)}
                    </select>
                  ) : (
                    <span className="pill">{m.provider}</span>
                  )}
                </td>
                {isEditing && draft ? (
                  <>
                    <td><input value={draft.price_in} onChange={(e) => setDraft({ ...draft, price_in: e.target.value })} /></td>
                    <td><input value={draft.price_out} onChange={(e) => setDraft({ ...draft, price_out: e.target.value })} /></td>
                    <td>
                      <input className="mono" value={draft.upstream_model} onChange={(e) => setDraft({ ...draft, upstream_model: e.target.value })} />
                      <input className="mono" style={{ marginTop: 4 }} placeholder="https://provider.example/v1" value={draft.base_url} onChange={(e) => setDraft({ ...draft, base_url: e.target.value })} />
                    </td>
                    <td><input type="checkbox" aria-label={`Enable or disable ${m.model}`} checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} /></td>
                    <td>{m.agent_count}</td>
                    <td>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button disabled={busy} onClick={() => saveEdit(m)}>{busy ? '...' : 'Save'}</button>
                        <button className="ghost" onClick={() => { setEditing(null); setDraft(null) }}>Cancel</button>
                      </div>
                    </td>
                  </>
                ) : (
                  <>
                    <td>{'$' + (m.price_in_1m_usd_micros / 1e6).toFixed(4)}/1M</td>
                    <td>{'$' + (m.price_out_1m_usd_micros / 1e6).toFixed(4)}/1M</td>
                    {isAdmin && <td className="mono small">{m.base_url ? `${m.upstream_model} @ ${m.base_url}` : m.upstream_model}</td>}
                    {isAdmin && <td><input type="checkbox" aria-label={`Enable or disable ${m.model}`} checked={m.enabled} disabled={busy} onChange={() => toggleEnabled(m)} /></td>}
                    {isAdmin && <td>{m.agent_count}</td>}
                    {isAdmin && (
                      <td>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button className="ghost" onClick={() => { setEditing(m.model); setDraft(draftFromModel(m)) }}>Edit</button>
                          <button className="ghost" disabled={busy || m.agent_count > 0} title={m.agent_count > 0 ? 'Used by agents; disable instead' : ''} onClick={() => removeModel(m)}>Delete</button>
                        </div>
                      </td>
                    )}
                  </>
                )}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/* ---------------- docs ---------------- */
function Docs() {
  return (
    <div>
      <div className="card">
        <h2>Quickstart</h2>
        <p className="muted small">Create an API key in the API Keys tab, then point any OpenAI SDK at the gateway.</p>
        <pre>{`import OpenAI from 'openai'

const client = new OpenAI({
  baseURL: 'https://<your-deployment>/api/v1',
  apiKey: 'sk-thirdeye-…',
})

const res = await client.chat.completions.create({
  model: 'gpt-4o-mini',
  messages: [{ role: 'user', content: 'Hello!' }],
})
console.log(res.choices[0].message.content)`}</pre>
        <p className="muted small">Streaming works out of the box: pass <code>stream: true</code>.</p>
      </div>
      <div className="card">
        <h2>Plain curl</h2>
        <pre>{`curl https://<your-deployment>/api/v1/chat/completions \\
  -H "Authorization: Bearer sk-thirdeye-…" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "gpt-4o-mini",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'`}</pre>
      </div>
      <div className="card">
        <h2>Notes</h2>
        <ul className="muted small" style={{ paddingLeft: 18, lineHeight: 1.8 }}>
          <li>Rate limits are per key (RPM/TPM), set when you create the key.</li>
          <li>Brokered calls require a positive balance and are charged per token after completion.</li>
          <li>BYOK requests route through your own provider keys (see BYOK tab).</li>
          <li>Agents run LLM + MCP tool loops with per-run budgets; cron-scheduled agents fire via POST /api/cron/agents.</li>
          <li>Unknown models return 404; insufficient balance returns 402; limit breaches return 429.</li>
        </ul>
      </div>
    </div>
  )
}

export { Agents, Models, Docs }

export function Feedback() {
  const [kind, setKind] = useState('bug')
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [contact, setContact] = useState('')
  const [severity, setSeverity] = useState('normal')
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState<string | null>(null)
  const [mine, setMine] = useState<any[]>([])

  const loadMine = useCallback(async () => {
    try {
      const r = await api('/api/feedback/mine')
      setMine(r.items || [])
    } catch {
      setMine([])
    }
  }, [])

  useEffect(() => {
    loadMine()
  }, [loadMine])

  async function submit() {
    if (title.trim().length < 4) return toast('Give it a title of at least 4 characters.', 'error')
    if (body.trim().length < 10) return toast('Describe it in a little more detail.', 'error')
    setBusy(true)
    try {
      const r = await api('/api/feedback', {
        method: 'POST',
        body: JSON.stringify({
          kind,
          title: title.trim(),
          body: body.trim(),
          severity,
          contact: contact.trim() || null,
          page: window.location.pathname,
        }),
      })
      setSent(r.id)
      setTitle('')
      setBody('')
      setContact('')
      toast('Report received.', 'ok')
      loadMine()
    } catch (e: any) {
      toast(e.message || 'Could not send the report.', 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="card">
      <h2>Report an issue or send an idea</h2>
      <p className="muted small">
        Goes straight into the triage queue we actually read. For a billing or deposit problem, include the transaction
        hash and the chain so it can be matched without a round trip. Reports are stored with your account when you are
        signed in, and contact details are optional.
      </p>

      <div className="row">
        <select value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="bug">Bug</option>
          <option value="idea">Idea</option>
          <option value="billing">Billing or deposit</option>
          <option value="docs">Documentation</option>
          <option value="agent">Agent behaviour</option>
          <option value="partnership">Partnership</option>
          <option value="other">Other</option>
        </select>
        <select value={severity} onChange={(e) => setSeverity(e.target.value)}>
          <option value="low">Low</option>
          <option value="normal">Normal</option>
          <option value="high">High</option>
          <option value="blocking">Blocking</option>
        </select>
      </div>

      <label className="muted small">Summary</label>
      <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} placeholder="Deposit credited twice" />

      <label className="muted small">What happened</label>
      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        maxLength={4000}
        rows={5}
        placeholder="What you did, what you expected, what happened instead. Tx hash and chain if money is involved."
      />

      <label className="muted small">Contact (optional, only if you want a reply)</label>
      <input value={contact} onChange={(e) => setContact(e.target.value)} maxLength={320} placeholder="email, @handle or address" />

      <div className="row">
        <button className="primary" onClick={submit} disabled={busy}>
          {busy ? 'Sending…' : 'Send report'}
        </button>
        {sent && <span className="pill on">received {sent.slice(0, 8)}</span>}
      </div>

      {mine.length > 0 && (
        <>
          <h3>Your reports</h3>
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Kind</th>
                <th>Summary</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {mine.map((m) => (
                <tr key={m.id}>
                  <td className="mono small">{String(m.created_at).slice(0, 16).replace('T', ' ')}</td>
                  <td>{m.kind}</td>
                  <td>{m.title}</td>
                  <td>
                    <span className="pill">{m.status}</span>
                    {m.note && <div className="muted small">{m.note}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  )
}
