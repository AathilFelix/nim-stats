import { describe, expect, it, vi } from "vitest"
import { memoizeInIsolate } from "@/lib/cache/isolate-memo"

describe("memoizeInIsolate", () => {
  it("serves repeat calls from memory until the TTL passes", async () => {
    let t = 0
    const fn = vi.fn(async (days: number) => ({ days, n: fn.mock.calls.length }))
    const memo = memoizeInIsolate(fn, 60_000, () => t)

    expect(await memo(90)).toEqual({ days: 90, n: 1 })
    t = 59_999
    expect(await memo(90)).toEqual({ days: 90, n: 1 })
    expect(fn).toHaveBeenCalledTimes(1)

    t = 60_000
    expect(await memo(90)).toEqual({ days: 90, n: 2 })
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it("keys entries by arguments", async () => {
    const fn = vi.fn(async (h: number, b: number) => h * b)
    const memo = memoizeInIsolate(fn, 60_000, () => 0)
    await memo(12, 10)
    await memo(24, 20)
    await memo(12, 10)
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it("does not remember failures", async () => {
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("kv down"))
      .mockResolvedValue("ok")
    const memo = memoizeInIsolate(fn, 60_000, () => 0)
    await expect(memo()).rejects.toThrow("kv down")
    expect(await memo()).toBe("ok")
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it("stays bounded under many distinct keys", async () => {
    const fn = vi.fn(async (k: number) => k)
    const memo = memoizeInIsolate(fn, 60_000, () => 0)
    for (let k = 0; k < 100; k++) await memo(k)
    // The newest key is still memoized; the oldest was evicted.
    await memo(99)
    await memo(0)
    expect(fn).toHaveBeenCalledTimes(101)
  })
})
