import { describe, expect, it } from "vitest"

import { rankOverall } from "@/components/discover/use-case-rankings"
import type { NIMModel } from "@/components/dashboard/mock-data"
import { speedHistory } from "@/lib/utils"

describe("unmeasured speed", () => {
  it("is dropped from the history rather than stored as zero", () => {
    expect(speedHistory([468.42, null, 0, 357.9])).toEqual([468.4, 0, 357.9])
  })

  it("keeps a model in the overall ranking", () => {
    const m = (id: string, throughput: number) => ({ id, throughput, reliability: 100, congestion: 0 }) as NIMModel
    expect(rankOverall([m("a", 0), m("b", 20), m("c", 80)]).map((x) => x.id)).toEqual(["c", "b", "a"])
  })
})
