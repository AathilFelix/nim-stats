// A short-lived, per-isolate copy of cached data for the responses Workers
// Cache never stores.
//
// The HTML pages are served from Workers Cache, so their data is read from KV
// once per regeneration. The agent-facing responses are not: Markdown
// negotiation (proxy rewrite to /api/markdown) and the force-dynamic
// /api/fleet/* routes always run in vinext's bypass stage, and every one of
// them read its unstable_cache entry (plus tag markers) from KV again, for data
// that only changes once per site refresh.
//
// This keeps the resolved value in module scope for `ttlMs`, so repeat requests
// landing on the same isolate skip KV entirely. Only settled values are kept,
// never a pending promise: Workers forbid one request from awaiting I/O that
// another request started.
//
// Do NOT use this for page renders. A page regenerated from a value memoized
// before a revalidation would be stored in Workers Cache until the next one.
// Uncached responses are only ever `ttlMs` behind, which is far inside one
// refresh interval.

type Entry<T> = { value: T; expiresAt: number }

const MAX_ENTRIES = 32

export function memoizeInIsolate<A extends unknown[], T>(
  fn: (...args: A) => Promise<T>,
  ttlMs: number,
  now: () => number = Date.now,
): (...args: A) => Promise<T> {
  const entries = new Map<string, Entry<T>>()

  return async (...args: A): Promise<T> => {
    const key = JSON.stringify(args)
    const t = now()
    const hit = entries.get(key)
    if (hit && hit.expiresAt > t) return hit.value

    const value = await fn(...args)
    entries.delete(key)
    // Arguments are validated enums upstream, so this stays tiny; the cap is
    // only a backstop against an unbounded key space.
    if (entries.size >= MAX_ENTRIES) {
      const oldest = entries.keys().next().value
      if (oldest !== undefined) entries.delete(oldest)
    }
    entries.set(key, { value, expiresAt: now() + ttlMs })
    return value
  }
}
