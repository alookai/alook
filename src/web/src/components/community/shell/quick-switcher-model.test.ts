import { describe, expect, it } from "vitest"
import {
  filterQuickSwitcherItems,
  fuzzyMatchField,
  type QuickSwitcherItem,
} from "./quick-switcher-model"

function makeItem(overrides: Partial<QuickSwitcherItem> & { id: string; label: string }): QuickSwitcherItem {
  return {
    kind: "channel",
    href: `/c/s1/${overrides.id}`,
    ...overrides,
  }
}

describe("quick-switcher-model", () => {
  it("keeps bounded top-K ordering for empty queries across visited and unvisited items", () => {
    const visited = Array.from({ length: 12 }, (_, i) =>
      makeItem({
        id: `v-${i}`,
        label: `Visited ${i}`,
        visitedRank: 11 - i,
      }),
    )
    const unvisited = Array.from({ length: 15 }, (_, i) =>
      makeItem({
        id: `u-${i}`,
        label: `Unvisited ${i}`,
        kind: i % 2 === 0 ? "channel" : "dm",
        recentAt: (i % 5) * 100,
      }),
    )

    const results = filterQuickSwitcherItems([...visited, ...unvisited], "")
    expect(results).toHaveLength(12)
    expect(results.slice(0, 10).map((item) => item.id)).toEqual([
      "v-11",
      "v-10",
      "v-9",
      "v-8",
      "v-7",
      "v-6",
      "v-5",
      "v-4",
      "v-3",
      "v-2",
    ])
    expect(results.slice(10).map((item) => item.id)).toEqual(["u-14", "u-4"])
  })

  it("bounds search results to 24 and preserves score, visited, recency, and label tie-breaking", () => {
    const items = Array.from({ length: 30 }, (_, i) =>
      makeItem({
        id: `ch-${i}`,
        label: i === 29 ? "alpha" : `alpha-${String(i).padStart(2, "0")}`,
        subtitle: `Server ${i}`,
        parentChannelName: i % 3 === 0 ? "Parent Engineering" : undefined,
        keywords: `tag-${i} #${1000 + i}`,
        recentAt: i,
        visitedRank: i === 5 ? 0 : undefined,
      }),
    )

    const first = filterQuickSwitcherItems(items, "alpha")
    const second = filterQuickSwitcherItems(items, "alpha")
    expect(first).toHaveLength(24)
    expect(second.map((item) => item.id)).toEqual(first.map((item) => item.id))
    expect(first[0]?.id).toBe("ch-29")
    expect(first[1]?.id).toBe("ch-5")
    expect(first[2]?.id).toBe("ch-28")

    expect(filterQuickSwitcherItems(items, "parent").map((item) => item.id)).toContain("ch-0")
    expect(filterQuickSwitcherItems(items, "server").length).toBe(24)
    expect(filterQuickSwitcherItems(items, "tag-17").map((item) => item.id)).toEqual(["ch-17"])
    expect(filterQuickSwitcherItems(items, "#1009").map((item) => item.id)).toEqual(["ch-9"])
  })

  it("matches exact, prefix, boundary, substring, and subsequence tokens consistently", () => {
    expect(fuzzyMatchField("general", "")).toBeNull()
    expect(fuzzyMatchField("general", "general")).toEqual({
      score: 120,
      indices: [0, 1, 2, 3, 4, 5, 6],
    })
    expect(fuzzyMatchField("design-review", "des")).toEqual({
      score: 96,
      indices: [0, 1, 2],
    })
    expect(fuzzyMatchField("design-review", "rev")).toEqual({
      score: 84,
      indices: [7, 8, 9],
    })
    expect(fuzzyMatchField("design-review", "sign")?.score).toBeLessThan(84)
    expect(fuzzyMatchField("design-review", "dr")?.indices).toEqual([0, 7])
    expect(fuzzyMatchField("design-review", "drev")?.indices).toEqual([0, 7, 8, 9])
    expect(fuzzyMatchField("abcdefghij", "beh")).toBeNull()
    expect(fuzzyMatchField("general", "xyz")).toBeNull()
  })
})
