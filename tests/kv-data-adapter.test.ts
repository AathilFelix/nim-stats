import { execSync } from "node:child_process"
import { describe, expect, it, vi } from "vitest"

vi.mock("vinext/shims/request-context", () => ({ getRequestExecutionContext: () => undefined }))

const { default: createSiteKvDataCacheAdapter, withoutImplicitSoftTags } = await import(
  "@/lib/cache/kv-data-adapter.runtime"
)

function fakeKv(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial))
  const reads: string[] = []
  return {
    reads,
    store,
    get: vi.fn(async (key: string | string[]) => {
      if (Array.isArray(key)) {
        reads.push(...key)
        return new Map(key.map((k) => [k, store.get(k) ?? null]))
      }
      reads.push(key)
      return store.get(key) ?? null
    }),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value)
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key)
    }),
  }
}

const SOFT_TAGS = ["_N_T_/", "_N_T_/layout", "_N_T_/page"]

describe("withoutImplicitSoftTags", () => {
  it("drops only the implicit path tags", () => {
    expect(withoutImplicitSoftTags({ softTags: [...SOFT_TAGS, "fleet"], revalidate: 5 })).toEqual({
      softTags: ["fleet"],
      revalidate: 5,
    })
    expect(withoutImplicitSoftTags(undefined)).toBeUndefined()
  })
})

describe("site KV data adapter", () => {
  async function seeded() {
    const kv = fakeKv()
    const handler = createSiteKvDataCacheAdapter({ env: { VINEXT_KV_CACHE: kv } })
    await handler.set("k", { kind: "FETCH", data: { headers: {}, body: "x", url: "" }, revalidate: 60, tags: ["fleet"] } as never, {
      tags: ["fleet"],
    })
    kv.reads.length = 0
    return { kv, handler }
  }

  it("never reads implicit path-tag markers", async () => {
    const { kv, handler } = await seeded()
    const hit = await handler.get("k", { softTags: SOFT_TAGS })
    expect(hit?.value).toBeTruthy()
    expect(kv.reads.some((k) => k.includes("_N_T_"))).toBe(false)
  })

  it("still honours a real tag invalidation", async () => {
    const { handler } = await seeded()
    await new Promise((r) => setTimeout(r, 2))
    await handler.revalidateTag("fleet")
    expect(await handler.get("k", { softTags: SOFT_TAGS })).toBeNull()
  })
})

// The adapter is only correct while nothing writes path-tag markers.
describe("no revalidatePath", () => {
  it("is called anywhere in the app", () => {
    let hits = ""
    try {
      hits = execSync("git grep -n 'revalidatePath(' -- app lib scripts", { encoding: "utf8" })
    } catch {
      hits = "" // git grep exits 1 on no match
    }
    // Comments that mention it don't count, only code that calls it.
    const calls = hits
      .split("\n")
      .filter((line) => line && !/^[^:]+:\d+:\s*(\/\/|\*|\/\*)/.test(line))
    expect(calls).toEqual([])
  })
})
