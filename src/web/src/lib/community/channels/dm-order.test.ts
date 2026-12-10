import { describe, expect, it } from "vitest"
import { sortDmsByActivity } from "./dm-order"

describe("DM sidebar order", () => {
  it("sorts recent activity first and uses channel id as the stable tie-break", () => {
    expect(sortDmsByActivity([
      { id: "dm-z", activityAt: "2026-09-27T02:00:00.000Z" },
      { id: "dm-b", activityAt: "2026-09-27T03:00:00.000Z" },
      { id: "dm-a", activityAt: "2026-09-27T03:00:00.000Z" },
    ]).map((dm) => dm.id)).toEqual(["dm-a", "dm-b", "dm-z"])
  })

  it("does not let unread presentation reorder equal-activity conversations", () => {
    expect(sortDmsByActivity([
      { id: "dm-b", activityAt: "2026-09-27T03:00:00.000Z", unread: true },
      { id: "dm-a", activityAt: "2026-09-27T03:00:00.000Z", unread: false },
    ]).map((dm) => dm.id)).toEqual(["dm-a", "dm-b"])
  })

  it("matches SQLite BINARY ordering for equal-activity mixed-case nanoids", () => {
    const activityAt = "2026-09-27T03:00:00.000Z"

    expect(sortDmsByActivity([
      { id: "kMRip4KDm4Ki2HU8vQ2qd", activityAt },
      { id: "bc02tEwQaazjdPwrMuNih", activityAt },
      { id: "XzKeKetmiRMJ16hwOrhSl", activityAt },
      { id: "3kY1MAppCm6RYM4IvnXPN", activityAt },
    ]).map((dm) => dm.id)).toEqual([
      "3kY1MAppCm6RYM4IvnXPN",
      "XzKeKetmiRMJ16hwOrhSl",
      "bc02tEwQaazjdPwrMuNih",
      "kMRip4KDm4Ki2HU8vQ2qd",
    ])
  })

  it("keeps pinned conversations above unpinned ones regardless of recent activity", () => {
    expect(sortDmsByActivity([
      { id: "dm-fresh", activityAt: "2026-12-09T12:00:00.000Z", pinnedAt: null },
      { id: "dm-pin-old", activityAt: "2026-12-08T08:00:00.000Z", pinnedAt: "2026-12-09T09:00:00.000Z" },
      { id: "grp-pin-active", activityAt: "2026-12-09T10:00:00.000Z", pinnedAt: "2026-12-09T08:00:00.000Z" },
    ]).map((dm) => dm.id)).toEqual([
      "grp-pin-active",
      "dm-pin-old",
      "dm-fresh",
    ])
  })
})
