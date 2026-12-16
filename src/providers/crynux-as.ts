import { UpstreamError, mapTimeoutError, requestSignal } from './index.js'

export function normalizeCrynuxBaseUrl(value: string): string {
  const raw = String(value || '').trim().replace(/\/+$/, '')
  if (!raw) throw new Error('Crynux AS base URL is required')
  const url = new URL(raw)
  if (url.protocol !== 'https:') throw new Error('Crynux AS requires HTTPS')
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('Crynux AS base URL must not contain embedded credentials or query parameters')
  }
  return url.toString().replace(/\/+$/, '')
}

export function createCrynuxAsClient({
  baseUrl,
  apiKey,
  fetchImpl = fetch,
}: {
  baseUrl: string
  apiKey: string
  fetchImpl?: typeof fetch
}) {
  const endpoint = `${normalizeCrynuxBaseUrl(baseUrl)}/chat/completions`

  async function request(params: Record<string, any>, stream: boolean, timeoutMs?: number): Promise<Response> {
    if (!apiKey) throw new Error('Crynux AS credential is required')
    const signal = requestSignal(timeoutMs)
    let response: Response
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ ...params, stream }),
        ...(signal ? { signal } : {}),
      })
    } catch (error: any) {
      mapTimeoutError(error, timeoutMs)
    }
    if (!response!.ok) {
      // Do not echo upstream bodies: providers can accidentally reflect request metadata.
      const status = response!.status
      throw new UpstreamError(`Crynux AS request failed with HTTP ${status}`, status)
    }
    return response!
  }

  return {
    async chatCompletions(params: Record<string, any>, timeoutMs?: number) {
      const response = await request(params, false, timeoutMs)
      let data: any
      try {
        data = await response.json()
      } catch (error: any) {
        mapTimeoutError(error, timeoutMs)
      }
      const choice = data.choices?.[0]
      const message = choice?.message ?? {}
      const content = message.content ?? ''
      return {
        id: data.id,
        content,
        prompt_tokens: typeof data.usage?.prompt_tokens === 'number'
          ? data.usage.prompt_tokens : Math.ceil(JSON.stringify(params.messages || []).length / 4),
        completion_tokens: typeof data.usage?.completion_tokens === 'number'
          ? data.usage.completion_tokens : Math.ceil(String(content).length / 4),
        usage: data.usage ?? {
          prompt_tokens: typeof data.usage?.prompt_tokens === 'number'
            ? data.usage.prompt_tokens : Math.ceil(JSON.stringify(params.messages || []).length / 4),
          completion_tokens: typeof data.usage?.completion_tokens === 'number'
            ? data.usage.completion_tokens : Math.ceil(String(content).length / 4),
        },
        tool_calls: message.tool_calls,
        raw: data,
      }
    },
    streamChatCompletions(params: Record<string, any>, timeoutMs?: number) {
      return request(params, true, timeoutMs)
    },
  }
}
