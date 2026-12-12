/**
 * Resolve the stable provider identity used by both platform-managed API keys and BYOK rows.
 * Hugging Face's OpenAI-compatible router is hosted at router.huggingface.co, but its
 * credential namespace is "huggingface", not the router hostname.
 */
export function providerKeyNameFromBaseUrl(baseUrl: string | null | undefined, fallback: string): string {
  if (!baseUrl) return fallback

  try {
    const url = new URL(baseUrl.startsWith('http') ? baseUrl : `https://${baseUrl}`)
    const host = url.hostname.toLowerCase()
    if (host === 'router.huggingface.co') return 'huggingface'

    return host.replace(/^api\./, '').replace(/\.[a-z]+$/, '')
  } catch {
    return fallback
  }
}
