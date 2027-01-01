import { community_shell_quick_switcher_kind_group } from "#paraglide/messages/community_shell_quick_switcher_kind_group"
import { community_shell_quick_switcher_group_members } from "#paraglide/messages/community_shell_quick_switcher_group_members"
import { community_shell_quick_switcher_kind_dm } from "#paraglide/messages/community_shell_quick_switcher_kind_dm"
import { community_social_friends_tab } from "#paraglide/messages/community_social_friends_tab"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it } from "vitest"
import {
  filterQuickSwitcherItems,
  formatQuickSwitcherGroupMeta,
  fuzzyMatchField,
  getHomeItems,
  getKindLabel,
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

  it("localizes home items, kind labels, group meta, and cache invalidation across locales", () => {
    expect(getHomeItems().map((item) => item.label)).toContain("Friends")
    expect(getKindLabel("dm")).toBe("DM")
    expect(formatQuickSwitcherGroupMeta(4)).toBe("Group · 4 members")
    expect(formatQuickSwitcherGroupMeta(0)).toBe("Group")

    const dynamicItem: QuickSwitcherItem = {
      id: "home:friends",
      kind: "home",
      get label() { return community_social_friends_tab() },
      href: "/c/me",
    }
    expect(filterQuickSwitcherItems([dynamicItem], "friends")).toHaveLength(1)

    setLocale("zh-CN")
    expect(getHomeItems().find((item) => item.id === "home:friends")?.label).toBe(community_social_friends_tab())
    expect(getKindLabel("dm")).toBe(community_shell_quick_switcher_kind_dm())
    expect(formatQuickSwitcherGroupMeta(4)).toBe(community_shell_quick_switcher_group_members({ count: "4" }))
    expect(formatQuickSwitcherGroupMeta(undefined)).toBe(community_shell_quick_switcher_kind_group())
    // cjk-fixture: verify zh-CN uses the dedicated group-chat label, not the marketing badge
    expect(formatQuickSwitcherGroupMeta(undefined)).toBe("群聊")
    expect(filterQuickSwitcherItems([dynamicItem], community_social_friends_tab())).toHaveLength(1)
  })

  afterEach(() => {
    setLocale("en")
  })
})
