/**
 * www.thirdeyeai.fs.kg is the canonical public address, served by Cloudflare Pages.
 *
 * Pages only knows how to serve the Vite build. The API, the docs, the status page and every other
 * public HTML surface are Hono routes that live in the Worker. Without this proxy Pages answers
 * every one of them with the SPA shell and HTTP 200, so `GET /api/livez` returns a doctype instead
 * of JSON and the site looks alive while nothing behind it works.
 *
 * So: Hono-owned paths are forwarded to the Worker, everything else is served as a static asset.
 * The list is explicit rather than a catch-all, because a catch-all would swallow the SPA routes.
 */

const WORKER_ORIGIN = 'https://thirdeye-ai.divine-art-15e6.workers.dev'

/** Paths the Hono app owns. Keep in step with the routes in src/routes/public.ts. */
const WORKER_PATHS =
  /^\/(api\/|api$|docs(\/|$)|status$|platform$|roadmap$|changelog$|partnerships$|agents$|team$|whitepaper$|contact$|blog(\/|$)|a2a$|\.well-known\/)/

type Env = { ASSETS: { fetch: (request: Request) => Promise<Response> } }
type Context = { request: Request; env: Env }

export const onRequest = async (context: Context): Promise<Response> => {
  const url = new URL(context.request.url)

  if (!WORKER_PATHS.test(url.pathname)) {
    return context.env.ASSETS.fetch(context.request)
  }

  const target = new URL(url.pathname + url.search, WORKER_ORIGIN)
  const proxied = new Request(target.toString(), context.request)
  // The Worker builds absolute URLs from the request host, so tell it which host the visitor used.
  proxied.headers.set('x-forwarded-host', url.host)
  proxied.headers.set('x-forwarded-proto', url.protocol.replace(':', ''))
  return fetch(proxied)
}
