import { describe, expect, it, vi } from "vitest"
import { sharedMaxAge, withEdgeResponseCache } from "@/lib/cache/edge-response-cache"

function fakeCache() {
  const store = new Map<string, Response>()
  return {
    store,
    match: vi.fn(async (req: Request) => store.get(req.url)?.clone()),
    put: vi.fn(async (req: Request, res: Response) => {
      store.set(req.url, res)
    }),
  }
}

const ROUTE_CC = "public, max-age=0, s-maxage=300, stale-while-revalidate=600"

function build(body = "hello", init: ResponseInit = {}) {
  return vi.fn(
    async () =>
      new Response(body, {
        status: 200,
        headers: { "Cache-Control": ROUTE_CC, Vary: "Accept" },
        ...init,
      }),
  )
}

describe("sharedMaxAge", () => {
  it("reads s-maxage and ignores max-age", () => {
    expect(sharedMaxAge(ROUTE_CC)).toBe(300)
    expect(sharedMaxAge("public, max-age=60")).toBeNull()
    expect(sharedMaxAge(null)).toBeNull()
  })
})

describe("withEdgeResponseCache", () => {
  it("builds once, then answers from the cache with the route's own headers", async () => {
    const cache = fakeCache()
    const fn = build()
    const req = () => new Request("https://site.test/api/fleet/reliability?days=90")

    const first = await withEdgeResponseCache(req(), "days=90", fn, cache)
    expect(first.headers.get("x-edge-cache")).toBe("MISS")
    expect(await first.text()).toBe("hello")

    const second = await withEdgeResponseCache(req(), "days=90", fn, cache)
    expect(second.headers.get("x-edge-cache")).toBe("HIT")
    expect(await second.text()).toBe("hello")
    expect(second.headers.get("Cache-Control")).toBe(ROUTE_CC)
    expect(second.headers.has("x-edge-original-cache-control")).toBe(false)
    expect(fn).toHaveBeenCalledTimes(1)

    const [, stored] = [...cache.store.entries()][0]
    expect(stored.headers.get("Cache-Control")).toBe("public, max-age=300")
  })

  it("keys on the variant, not the raw query string", async () => {
    const cache = fakeCache()
    const fn = build()
    await withEdgeResponseCache(new Request("https://site.test/x?junk=1"), "a", fn, cache)
    await withEdgeResponseCache(new Request("https://site.test/x?junk=2"), "a", fn, cache)
    await withEdgeResponseCache(new Request("https://site.test/x"), "b", fn, cache)
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it("never stores errors or responses without s-maxage", async () => {
    const cache = fakeCache()
    await withEdgeResponseCache(new Request("https://site.test/a"), "v", build("no", { status: 500 }), cache)
    await withEdgeResponseCache(
      new Request("https://site.test/b"),
      "v",
      build("no", { headers: { "Cache-Control": "no-store" } }),
      cache,
    )
    expect(cache.put).not.toHaveBeenCalled()
  })

  it("falls through when no cache is available or the cache throws", async () => {
    const fn = build()
    const res = await withEdgeResponseCache(new Request("https://site.test/a"), "v", fn, null)
    expect(await res.text()).toBe("hello")

    const broken = {
      match: vi.fn(async () => {
        throw new Error("boom")
      }),
      put: vi.fn(async () => {
        throw new Error("boom")
      }),
    }
    const res2 = await withEdgeResponseCache(new Request("https://site.test/a"), "v", fn, broken)
    expect(res2.status).toBe(200)
    expect(await res2.text()).toBe("hello")
  })
})
