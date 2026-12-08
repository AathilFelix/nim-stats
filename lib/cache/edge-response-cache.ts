// Shared per-location response cache for routes Workers Cache never stores.
//
// vinext answers the Markdown representation and the force-dynamic
// /api/fleet/* routes in its bypass stage, so each request runs the Worker and
// reads its data (and tag markers) from KV. An in-isolate memo doesn't cover
// this in production: low-traffic requests rarely land on the same isolate
// twice. The Cache API is shared by every isolate in a location, costs nothing
// per read, and keeps those requests off KV entirely.
//
// The time-to-live is the route's own `s-maxage`, i.e. the staleness it already
// declares for shared caches. Only 200s are stored.

const CACHE_KEY_PREFIX = "/__edge-response-cache"
const SHARED_MAX_AGE = /(?:^|,)\s*s-maxage\s*=\s*(\d+)/i

export type EdgeCacheStatus = "HIT" | "MISS" | "BYPASS"
export const EDGE_CACHE_HEADER = "x-edge-cache"
// The route's own Cache-Control, restored on a hit: the stored copy carries the
// Cache API's TTL instead, which must not leak to browsers.
const ORIGINAL_CACHE_CONTROL = "x-edge-original-cache-control"

type CacheLike = {
  match(request: Request): Promise<Response | undefined>
  put(request: Request, response: Response): Promise<void>
}

function defaultCache(): CacheLike | null {
  const storage = (globalThis as { caches?: { default?: CacheLike } }).caches
  return storage?.default ?? null
}

/** The `s-maxage` a response declares, or null when it declares none. */
export function sharedMaxAge(cacheControl: string | null): number | null {
  const m = cacheControl ? SHARED_MAX_AGE.exec(cacheControl) : null
  return m ? Number(m[1]) : null
}

/**
 * Serve `build()`'s response from the location's cache when present.
 *
 * `variant` must name everything the response depends on besides the URL path
 * (e.g. a validated query value). The raw query string is deliberately NOT part
 * of the key, so junk parameters can't force misses.
 */
export async function withEdgeResponseCache(
  req: Request,
  variant: string,
  build: () => Promise<Response>,
  cache: CacheLike | null = defaultCache(),
): Promise<Response> {
  if (!cache || (req.method !== "GET" && req.method !== "HEAD")) return build()

  const url = new URL(req.url)
  const key = new Request(`${url.origin}${CACHE_KEY_PREFIX}${url.pathname}?v=${encodeURIComponent(variant)}`)

  try {
    const hit = await cache.match(key)
    if (hit) {
      const original = hit.headers.get(ORIGINAL_CACHE_CONTROL)
      const restored = withStatus(hit, "HIT")
      restored.headers.delete(ORIGINAL_CACHE_CONTROL)
      if (original) restored.headers.set("Cache-Control", original)
      return restored
    }
  } catch {
    // A cache failure must never take the route down.
  }

  const res = await build()
  const ttl = sharedMaxAge(res.headers.get("Cache-Control"))
  if (res.status !== 200 || !ttl || res.headers.has("Set-Cookie")) return withStatus(res, "BYPASS")

  const stored = new Headers(res.headers)
  // The Cache API keys on the URL alone here, and the variant is in the key.
  stored.delete("Vary")
  stored.set(ORIGINAL_CACHE_CONTROL, res.headers.get("Cache-Control") ?? "")
  stored.set("Cache-Control", `public, max-age=${ttl}`)
  try {
    await cache.put(key, new Response(res.clone().body, { status: 200, headers: stored }))
  } catch {
    // Not cached this time; the next request tries again.
  }
  return withStatus(res, "MISS")
}

function withStatus(res: Response, status: EdgeCacheStatus): Response {
  const headers = new Headers(res.headers)
  headers.set(EDGE_CACHE_HEADER, status)
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}
