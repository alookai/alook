import { describe, it, expect } from "vitest"
import { findMessageIndex } from "@/hooks/community/use-conversation-scroll-geometry"
import { flattenMessageItems, computeBelowCount, stabilizeFirstRowGrouping } from "./message-list-items"
import type { Msg } from "../models/message"

function msg(overrides: Partial<Msg> & { id: string }): Msg {
  return {
    type: "chat",
    authorId: "alice",
    authorName: "Alice",
    content: "hello",
    createdAt: "2026-01-01T10:00:00.000Z",
    ...overrides,
  }
}

describe("flattenMessageItems", () => {
  it("splits8px internal and16px external gaps across the adjacent canonical author rows", () => {
    const rows = flattenMessageItems([
      msg({ id: "m1" }), msg({ id: "m2", authorName: "Renamed Alice" }), msg({ id: "m3" }),
      msg({ id: "m4", authorId: "another-alice" }),
    ], undefined).filter(item => item.kind === "message")
    expect(rows.map(item => item.m.grouped)).toEqual([false, true, true, false])
    expect(rows).toMatchObject([
      { paddingTop: 8, paddingBottom: 4 }, { paddingTop: 4, paddingBottom: 4 },
      { paddingTop: 4, paddingBottom: 8 }, { paddingTop: 8, paddingBottom: 8 },
    ])
  })

  it.each([
    { type: "system" as const },
    { replyTo: { id: "prior", authorName: "Alice", text: "reply" } },
    { authorId: undefined },
  ])("does not group either side of a system/reply/unknown-identity row: %j", (boundary) => {
    const rows = flattenMessageItems([msg({ id: "m1" }), msg({ id: "m2", ...boundary }), msg({ id: "m3" })], undefined)
      .filter(item => item.kind === "message")
    expect(rows.map(item => item.m.grouped)).toEqual([false, false, false])
    const middlePadding = "type" in boundary && boundary.type === "system"
      ? { paddingTop: 4, paddingBottom: 4 }
      : { paddingTop: 8, paddingBottom: 8 }
    expect(rows).toMatchObject([
      { paddingTop: 8, paddingBottom: 8 },
      middlePadding,
      { paddingTop: 8, paddingBottom: 8 },
    ])
  })

  it("breaks grouping at New while preserving the pending-window avatar rule without an unknown spacing link", () => {
    const rows = flattenMessageItems([msg({ id: "m1" }), msg({ id: "m2" })], "m2", true)
      .filter(item => item.kind === "message")
    expect(rows.map(item => item.m.grouped)).toEqual([true, false])
    expect(rows).toMatchObject([{ paddingTop: 8, paddingBottom: 8 }, { paddingTop: 8, paddingBottom: 8 }])
  })
  it.each(["2026-01-01T10:07:00.000Z", "2026-01-01T09:59:00.000Z"])("does not join an exact7-minute or reverse-time boundary for confirmed messages: %s", (createdAt) => {
    const rows = flattenMessageItems([msg({ id: "m1", seq: 1 }), msg({ id: "m2", seq: 2, createdAt })], undefined)
      .filter(item => item.kind === "message")
    expect(rows.map(item => item.m.grouped)).toEqual([false, false])
    expect(rows).toMatchObject([{ paddingTop: 8, paddingBottom: 8 }, { paddingTop: 8, paddingBottom: 8 }])
  })

  it("clamps negative elapsed time to 0 for unsequenced optimistic rows without affecting confirmed rows", () => {
    const optimisticRows = flattenMessageItems([
      msg({ id: "m1", seq: 1, createdAt: "2026-01-01T10:00:02.000Z" }),
      msg({ id: "temp_2", createdAt: "2026-01-01T10:00:01.000Z" }),
      msg({ id: "temp_3", createdAt: "2026-01-01T10:00:01.500Z" }),
    ], undefined).filter(item => item.kind === "message")
    expect(optimisticRows.map(item => item.m.grouped)).toEqual([false, true, true])
    expect(optimisticRows).toMatchObject([
      { paddingTop: 8, paddingBottom: 4 },
      { paddingTop: 4, paddingBottom: 4 },
      { paddingTop: 4, paddingBottom: 8 },
    ])

    // Optimistic rows that are legitimately >= 7 minutes ahead still break grouping.
    const lateOptimisticRows = flattenMessageItems([
      msg({ id: "m1", seq: 1, createdAt: "2026-01-01T10:00:00.000Z" }),
      msg({ id: "temp_late", createdAt: "2026-01-01T10:07:00.000Z" }),
    ], undefined).filter(item => item.kind === "message")
    expect(lateOptimisticRows.map(item => item.m.grouped)).toEqual([false, false])

    // Confirmed reverse-time rows stay ungrouped.
    const confirmedRows = flattenMessageItems([
      msg({ id: "m1", seq: 1, createdAt: "2026-01-01T10:00:02.000Z" }),
      msg({ id: "m2", seq: 2, createdAt: "2026-01-01T10:00:01.000Z" }),
    ], undefined).filter(item => item.kind === "message")
    expect(confirmedRows.map(item => item.m.grouped)).toEqual([false, false])
  })

  it("skips backward midnight date dividers for unsequenced optimistic rows and inherits prevDate", () => {
    const day2Confirmed = new Date(2026, 0, 2, 0, 0, 0, 200).toISOString()
    const day1Optimistic1 = new Date(2026, 0, 1, 23, 59, 59, 800).toISOString()
    const day1Optimistic2 = new Date(2026, 0, 1, 23, 59, 59, 900).toISOString()
    const day2Later = new Date(2026, 0, 2, 0, 0, 1, 0).toISOString()

    const sameAuthorItems = flattenMessageItems([
      msg({ id: "m1", seq: 1, createdAt: day2Confirmed }),
      msg({ id: "temp_2", createdAt: day1Optimistic1 }),
      msg({ id: "temp_3", createdAt: day1Optimistic2 }),
      msg({ id: "temp_4", createdAt: day2Later }),
    ], undefined)
    expect(sameAuthorItems.filter(item => item.kind === "divider").map(item => item.messageId)).toEqual(["m1"])
    expect(sameAuthorItems.filter(item => item.kind === "message").map(item => item.m.grouped)).toEqual([false, true, true, true])

    // Different author optimistic row across backward midnight still skips the backward divider without grouping.
    const diffAuthorItems = flattenMessageItems([
      msg({ id: "m1", seq: 1, authorId: "alice", createdAt: day2Confirmed }),
      msg({ id: "temp_2", authorId: "bob", authorName: "Bob", createdAt: day1Optimistic1 }),
      msg({ id: "temp_3", authorId: "bob", authorName: "Bob", createdAt: day2Later }),
    ], undefined)
    expect(diffAuthorItems.filter(item => item.kind === "divider").map(item => item.messageId)).toEqual(["m1"])
    expect(diffAuthorItems.filter(item => item.kind === "message").map(item => item.m.grouped)).toEqual([false, false, true])

    // Confirmed backward midnight still emits the repeated day divider.
    const confirmedItems = flattenMessageItems([
      msg({ id: "m1", seq: 1, createdAt: day2Confirmed }),
      msg({ id: "m2", seq: 2, createdAt: day1Optimistic1 }),
    ], undefined)
    expect(confirmedItems.filter(item => item.kind === "divider").map(item => item.messageId)).toEqual(["m1", "m2"])
    expect(confirmedItems.filter(item => item.kind === "message").map(item => item.m.grouped)).toEqual([false, false])
  })
  it("gives the leading content, date and message independent stable rows", () => {
    const items = flattenMessageItems([msg({ id: "m1" })], undefined)
    expect(items.map(item => item.kind)).toEqual(["leading", "divider", "message"])
    expect(items[1]).toMatchObject({ messageId: "m1", dateLabel: expect.any(String) })
    expect(items[2]).toMatchObject({ kind: "message", key: "msg:id:m1" })
    expect(items[2]).not.toHaveProperty("dateLabel")
  })

  it("adds a date row only at the first message of each day", () => {
    const items = flattenMessageItems([
      msg({ id: "m1" }),
      msg({ id: "m2", createdAt: "2026-01-01T10:01:00.000Z" }),
      msg({ id: "m3", createdAt: "2026-01-02T12:00:00.000Z" }),
    ], undefined)
    expect(items.filter(item => item.kind === "divider").map(item => item.messageId)).toEqual(["m1", "m3"])
    expect(items.filter(item => item.kind === "message").map(item => item.m.id)).toEqual(["m1", "m2", "m3"])
  })

  it("gives same-day New its own key while preserving the message keys", () => {
    const messages = [msg({ id: "m1" }), msg({ id: "m2" })]
    const items = flattenMessageItems(messages, "m2")
    expect(items).toHaveLength(5)
    expect(items[3]).toMatchObject({ kind: "divider", newDivider: true, messageId: "m2" })
    expect(items[3]).not.toHaveProperty("dateLabel")
    expect(items.filter(item => item.kind === "message").map(item => item.key))
      .toEqual(flattenMessageItems(messages, undefined).filter(item => item.kind === "message").map(item => item.key))
  })

  it("merges date and New in one divider before the actual message", () => {
    const items = flattenMessageItems([
      msg({ id: "m1", createdAt: "2026-01-01T12:00:00.000Z" }),
      msg({ id: "m2", createdAt: "2026-01-02T12:00:00.000Z" }),
    ], "m2")
    expect(items).toHaveLength(5)
    expect(items[3]).toMatchObject({ kind: "divider", messageId: "m2", newDivider: true, dateLabel: expect.any(String) })
    expect(items.filter(item => item.kind === "divider")).toHaveLength(2)
  })

  it("does not invent a New row for an absent anchor", () => {
    expect(flattenMessageItems([msg({ id: "m1" })], "absent").some(item => item.kind === "divider" && item.newDivider)).toBe(false)
  })

  it("keeps the old first message key when a same-day prepend removes its date prefix", () => {
    const anchor = msg({ id: "anchor", createdAt: "2026-01-01T12:01:00.000Z" })
    const original = flattenMessageItems([anchor], "anchor").find(item => item.kind === "message")!
    const next = flattenMessageItems([msg({ id: "older", createdAt: "2026-01-01T12:00:00.000Z" }), anchor], undefined)
      .find((item): item is Extract<typeof original, { kind: "message" }> =>
        item.kind === "message" && item.m.id === "anchor",
      )!
    expect(next.key).toBe(original.key)
    expect(next).not.toHaveProperty("dateLabel")
    expect(next).not.toHaveProperty("newDivider")
    expect(next.m.grouped).toBe(true)
  })

  it("marks a message 'grouped' when it's a same-author chat reply within the grouping window on the same day", () => {
    const items = flattenMessageItems(
      [
        msg({ id: "m1", authorName: "Alice", createdAt: "2026-01-01T10:00:00.000Z" }),
        msg({ id: "m2", authorName: "Alice", createdAt: "2026-01-01T10:01:00.000Z" }),
      ],
      undefined,
    )
    const messageItems = items.filter((i) => i.kind === "message")
    expect(messageItems[0].m.grouped).toBe(false)
    expect(messageItems[1].m.grouped).toBe(true)
  })

  it("does not group across a 7+ minute gap", () => {
    const items = flattenMessageItems(
      [
        msg({ id: "m1", authorName: "Alice", createdAt: "2026-01-01T10:00:00.000Z" }),
        msg({ id: "m2", authorName: "Alice", createdAt: "2026-01-01T10:08:00.000Z" }),
      ],
      undefined,
    )
    const messageItems = items.filter((i) => i.kind === "message")
    expect(messageItems[1].m.grouped).toBe(false)
  })

  it("does not group across a different author", () => {
    const items = flattenMessageItems(
      [
        msg({ id: "m1", authorName: "Alice", createdAt: "2026-01-01T10:00:00.000Z" }),
        msg({ id: "m2", authorId: "bob", authorName: "Bob", createdAt: "2026-01-01T10:01:00.000Z" }),
      ],
      undefined,
    )
    const messageItems = items.filter((i) => i.kind === "message")
    expect(messageItems[1].m.grouped).toBe(false)
  })

  it("does not group a reply message even from the same author within the window", () => {
    const items = flattenMessageItems(
      [
        msg({ id: "m1", authorName: "Alice", createdAt: "2026-01-01T10:00:00.000Z" }),
        msg({ id: "m2", authorName: "Alice", createdAt: "2026-01-01T10:01:00.000Z", replyTo: { id: "m1", authorName: "Alice", text: "hi" } }),
      ],
      undefined,
    )
    const messageItems = items.filter((i) => i.kind === "message")
    expect(messageItems[1].m.grouped).toBe(false)
  })

  it("forces the window-first chat message to grouped when an older page is still pending (hasMoreOlder) — avoids the reload avatar-flash", () => {
    // Reverse-infinite window with older content beyond the top: the first
    // message's true predecessor isn't loaded yet, so default it to grouped
    // (no avatar) rather than guess ungrouped and pop-out on prepend.
    const items = flattenMessageItems(
      [
        msg({ id: "m1", authorName: "Alice", createdAt: "2026-01-01T10:00:00.000Z" }),
        msg({ id: "m2", authorId: "bob", authorName: "Bob", createdAt: "2026-01-01T10:01:00.000Z" }),
      ],
      undefined,
      true,
    )
    const messageItems = items.filter((i) => i.kind === "message")
    // First message forced grouped despite having no prev (older page pending).
    expect(messageItems[0].m.grouped).toBe(true)
    // A genuinely different author below still groups by the real rule.
    expect(messageItems[1].m.grouped).toBe(false)
  })

  it("keeps the window-first message ungrouped when the top is truly reached (hasMoreOlder false) — its avatar shows correctly", () => {
    const items = flattenMessageItems(
      [msg({ id: "m1", authorName: "Alice", createdAt: "2026-01-01T10:00:00.000Z" })],
      undefined,
      false,
    )
    const messageItems = items.filter((i) => i.kind === "message")
    expect(messageItems[0].m.grouped).toBe(false)
  })

  it("does not force-group a window-first SYSTEM message even with an older page pending", () => {
    const items = flattenMessageItems(
      [msg({ id: "m1", type: "system", systemKind: "thread" })],
      undefined,
      true,
    )
    const messageItems = items.filter((i) => i.kind === "message")
    expect(messageItems[0].m.grouped).toBe(false)
  })

  it("does not group a system message even from the same author within the window", () => {
    const items = flattenMessageItems(
      [
        msg({ id: "m1", authorName: "Alice", createdAt: "2026-01-01T10:00:00.000Z" }),
        msg({ id: "m2", authorName: "Alice", createdAt: "2026-01-01T10:01:00.000Z", type: "system" }),
      ],
      undefined,
    )
    const messageItems = items.filter((i) => i.kind === "message")
    expect(messageItems[1].m.grouped).toBe(false)
  })

  it("does not group across a date-divider even if the author/window would otherwise match", () => {
    // Noon-to-noon (rather than a near-midnight boundary) so this holds
    // regardless of the test runner's local timezone offset — `dateKey`
    // compares LOCAL calendar days, and a near-midnight UTC pair can land
    // on the same local day in some timezones.
    const items = flattenMessageItems(
      [
        msg({ id: "m1", authorName: "Alice", createdAt: "2026-01-01T12:00:00.000Z" }),
        msg({ id: "m2", authorName: "Alice", createdAt: "2026-01-02T12:00:30.000Z" }),
      ],
      undefined,
    )
    const messageItems = items.filter((i) => i.kind === "message")
    expect(messageItems[1].m.grouped).toBe(false)
  })

  it("returns an empty array for no messages", () => {
    expect(flattenMessageItems([], undefined)).toEqual([])
  })

  it("gives every item a unique, stable key", () => {
    const items = flattenMessageItems(
      [
        msg({ id: "m1", createdAt: "2026-01-01T10:00:00.000Z" }),
        msg({ id: "m2", createdAt: "2026-01-01T10:01:00.000Z" }),
      ],
      "m2",
    )
    const keys = items.map((i) => i.key)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it("keeps repeated calendar-day boundaries distinct and excludes both loading edges from message counts", () => {
    const items = flattenMessageItems([
      msg({ id: "m1", seq: 1, createdAt: "2026-01-01T12:00:00.000Z" }),
      msg({ id: "m2", seq: 2, createdAt: "2026-01-02T12:00:00.000Z" }),
      msg({ id: "m3", seq: 3, createdAt: "2026-01-01T12:01:00.000Z" }),
    ], "m2", true, true)
    expect(new Set(items.map(item => item.key)).size).toBe(items.length)
    expect(items.filter(item => item.kind === "divider").map(item => item.messageId)).toEqual(["m1", "m2", "m3"])
    expect(items.at(-1)?.kind).toBe("trailing")
    expect(computeBelowCount(items, 0)).toBe(3)
    expect(computeBelowCount(items, items.length - 2)).toBe(0)
  })

  it("keeps the FlatItem key stable across temp id, server id, and GET refetch", () => {
    const keyFor = (message: Msg) =>
      flattenMessageItems([message], undefined, false, false, true, "u_me").find((item) => item.kind === "message")!.key
    const optimistic = msg({ id: "temp_1", authorId: "u_me", clientNonce: "nonce-1" })
    const reconciled = { ...optimistic, id: "message_1", seq: 8 }
    const refetched = { ...reconciled, content: "canonical", createdAt: "2026-01-01T10:00:01.000Z" }
    expect(keyFor(optimistic)).toBe(keyFor(reconciled))
    expect(keyFor(reconciled)).toBe(keyFor(refetched))
  })

  it.each([undefined, null, "viewer"])("keeps foreign message and divider keys stable across nonce publication with viewer=%s", viewerId => {
    const peer = msg({ id: "peer", seq: 8, authorId: "other", clientNonce: "foreign-nonce" })
    const before = flattenMessageItems([peer], "peer", false, false, true, viewerId)
    for (const clientNonce of [undefined, "replacement-nonce", "srv:fallback"]) {
      const after = flattenMessageItems([{ ...peer, clientNonce }], "peer", false, false, true, viewerId)
      expect(after.map(item => item.key)).toEqual(before.map(item => item.key))
      expect(after.find(item => item.kind === "message")?.m.clientNonce).toBe(clientNonce)
    }
  })

  it("pairs nonce identity with author and rejects server fallback nonces", () => {
    const keys = flattenMessageItems(
      [
        msg({ id: "m1", authorId: "u1", clientNonce: "same" }),
        msg({ id: "m2", authorId: "u2", clientNonce: "same" }),
        msg({ id: "m3", authorId: "u1", clientNonce: "srv:fallback" }),
        msg({ id: "m4", authorId: "u1" }),
      ],
      undefined, false, false, true, "u1",
    ).filter((item) => item.kind === "message").map((item) => item.key)
    const confirmedKey = flattenMessageItems([msg({ id: "confirmed-own", authorId: "u1", clientNonce: "same" })],
      undefined, false, false, true, "u1").find(item => item.kind === "message")!.key
    expect(keys[0]).toBe(confirmedKey)
    expect(keys[1]).toBe("msg:id:m2")
    expect(keys[0]).not.toBe(keys[1])
    expect(keys[2]).toBe("msg:id:m3")
    expect(keys[3]).toBe("msg:id:m4")
  })
})

describe("computeBelowCount", () => {
  // Three messages on the same day → [date-divider, message, message, message]
  const items = flattenMessageItems(
    [
      msg({ id: "m1", createdAt: "2026-01-01T10:00:00.000Z" }),
      msg({ id: "m2", createdAt: "2026-01-01T10:01:00.000Z" }),
      msg({ id: "m3", createdAt: "2026-01-01T10:02:00.000Z" }),
    ],
    undefined,
  )

  it("returns 0 when the last visible index is the last item", () => {
    expect(computeBelowCount(items, items.length - 1)).toBe(0)
  })

  it("counts only message rows strictly after the last visible index", () => {
    // lastVisibleIndex 1 (first message) → m2, m3 remain below = 2
    expect(computeBelowCount(items, items.findIndex(item => item.kind === "message" && item.m.id === "m1"))).toBe(2)
  })

  it("excludes divider rows below the fold from the count", () => {
    // Two days → [date-divider, m1, date-divider, m2]. With only the first
    // message visible (index 1), a naive itemCount-based count would report 2
    // (the trailing divider + m2); the message-only count is 1.
    const twoDay = flattenMessageItems(
      [
        msg({ id: "m1", createdAt: "2026-01-01T10:00:00.000Z" }),
        msg({ id: "m2", createdAt: "2026-01-02T10:00:00.000Z" }),
      ],
      undefined,
    )
    expect(twoDay.map((i) => i.kind)).toEqual(["leading", "divider", "message", "divider", "message"])
    expect(computeBelowCount(twoDay, 2)).toBe(1)
  })

  it("returns 0 for an empty list", () => {
    expect(computeBelowCount([], -1)).toBe(0)
  })

  it("returns 0 when lastVisibleIndex is at or beyond the last index", () => {
    expect(computeBelowCount(items, 99)).toBe(0)
  })
})

describe("stabilizeFirstRowGrouping", () => {
  it("keeps the first message grouped state stable across hasMoreOlder settlement on the same first row", () => {
    const messages = [
      msg({ id: "m10", authorId: "alice", createdAt: "2026-01-01T10:00:00.000Z" }),
      msg({ id: "m11", authorId: "bob", createdAt: "2026-01-01T10:01:00.000Z" }),
    ]
    const initial = stabilizeFirstRowGrouping(flattenMessageItems(messages, undefined, false), null)
    const initialFirst = initial.items.find((item) => item.kind === "message")!
    expect(initialFirst.kind === "message" && initialFirst.m.grouped).toBe(false)

    const settled = stabilizeFirstRowGrouping(
      flattenMessageItems(messages, undefined, true),
      initial.firstMessageGrouping,
    )
    const settledFirst = settled.items.find((item) => item.kind === "message")!
    expect(settledFirst.kind === "message" && settledFirst.m.grouped).toBe(false)

    const prepended = stabilizeFirstRowGrouping(
      flattenMessageItems(
        [msg({ id: "m9", authorId: "alice", createdAt: "2026-01-01T09:59:00.000Z" }), ...messages],
        undefined,
        true,
      ),
      settled.firstMessageGrouping,
    )
    const prependedRows = prepended.items.filter((item) => item.kind === "message")
    expect(prependedRows[0]?.m.id).toBe("m9")
    expect(prependedRows[0]?.m.grouped).toBe(true)
    expect(prependedRows[1]?.m.id).toBe("m10")
    expect(prependedRows[1]?.m.grouped).toBe(true)
  })

  it("releases grouped=true on the first message when hasMoreOlder settles true to false (channel start confirmed)", () => {
    const messages = [
      msg({ id: "m1", authorId: "alice", createdAt: "2026-01-01T10:00:00.000Z" }),
      msg({ id: "m2", authorId: "alice", createdAt: "2026-01-01T10:01:00.000Z" }),
    ]
    const pendingOlder = stabilizeFirstRowGrouping(flattenMessageItems(messages, undefined, true), null)
    const pendingRows = pendingOlder.items.filter((item) => item.kind === "message")
    expect(pendingRows[0]?.m.grouped).toBe(true)
    expect(pendingRows[1]?.m.grouped).toBe(true)

    const confirmedStart = stabilizeFirstRowGrouping(
      flattenMessageItems(messages, undefined, false),
      pendingOlder.firstMessageGrouping,
    )
    const confirmedRows = confirmedStart.items.filter((item) => item.kind === "message")
    expect(confirmedRows[0]?.m.id).toBe("m1")
    expect(confirmedRows[0]?.m.grouped).toBe(false)
    expect(confirmedRows[1]?.m.id).toBe("m2")
    expect(confirmedRows[1]?.m.grouped).toBe(true)
    expect(confirmedStart.firstMessageGrouping).toEqual({ key: "msg:id:m1", grouped: false })
  })

  it("interleaves private events chronologically, folds runs >= 4, breaks same-author grouping, scopes to window bounds, and excludes them from computeBelowCount", () => {
    const events = [1, 2, 3, 4, 5].map((n) => ({
      id: `pe-${n}`,
      eventKind: "webhook" as const,
      source: "Sentry",
      summary: `Alert ${n}`,
      provider: "sentry",
      createdAt: `2026-01-01T10:0${n}:00.000Z`,
    }))
    const messages = [
      msg({ id: "c1", authorId: "bot-1", createdAt: "2026-01-01T10:00:00.000Z" }),
      msg({ id: "c2", authorId: "bot-1", createdAt: "2026-01-01T10:06:00.000Z" }),
    ]

    const collapsed = flattenMessageItems(messages, undefined, false, false, true, undefined, undefined, events, false)
    const fold = collapsed.find((item) => item.kind === "private_event_fold")
    expect(fold).toMatchObject({
      kind: "private_event_fold",
      groupId: "pe-1",
      count: 3,
      expanded: false,
    })
    const visibleTimelineIds = collapsed
      .filter((item) => item.kind === "message" || item.kind === "private_event")
      .map((item) => (item.kind === "message" ? item.m.id : item.event.id))
    expect(visibleTimelineIds).toEqual(["c1", "pe-4", "pe-5", "c2"])

    // Same-author message after an interleaved private event must not group with c1.
    const c2Row = collapsed.find((item) => item.kind === "message" && item.m.id === "c2")
    expect(c2Row?.kind === "message" && c2Row.m.grouped).toBe(false)

    const pe4 = collapsed.find((item) => item.kind === "private_event" && item.event.id === "pe-4")
    const pe5 = collapsed.find((item) => item.kind === "private_event" && item.event.id === "pe-5")
    expect(pe4?.kind === "private_event" && pe4.paddingTop).toBe(2)
    expect(pe4?.kind === "private_event" && pe4.paddingBottom).toBe(2)
    expect(pe5?.kind === "private_event" && pe5.paddingTop).toBe(2)

    const c1Idx = collapsed.findIndex((item) => item.kind === "message" && item.m.id === "c1")
    expect(computeBelowCount(collapsed, c1Idx)).toBe(1)

    const expanded = flattenMessageItems(messages, undefined, false, false, true, undefined, new Set(["pe-1"]), events, false)
    expect(expanded.find((item) => item.kind === "private_event_fold")).toMatchObject({
      groupId: "pe-1",
      count: 3,
      expanded: true,
    })
    expect(
      expanded
        .filter((item) => item.kind === "message" || item.kind === "private_event")
        .map((item) => (item.kind === "message" ? item.m.id : item.event.id)),
    ).toEqual(["c1", "pe-1", "pe-2", "pe-3", "pe-4", "pe-5", "c2"])

    // Out-of-window events are excluded when older/newer history exists, while tail events render when at live tail.
    const bounded = flattenMessageItems(
      messages,
      undefined,
      true,
      false,
      true,
      undefined,
      undefined,
      [
        { id: "pe-before", eventKind: "schedule", source: "Schedule", summary: "Before", createdAt: "2026-01-01T09:50:00.000Z" },
        { id: "pe-inside", eventKind: "schedule", source: "Schedule", summary: "Inside", createdAt: "2026-01-01T10:03:00.000Z" },
        { id: "pe-after", eventKind: "schedule", source: "Schedule", summary: "After", createdAt: "2026-01-01T10:15:00.000Z" },
      ],
      true,
    )
    expect(bounded.filter((item) => item.kind === "private_event").map((item) => item.event.id)).toEqual(["pe-inside"])

    const tail = flattenMessageItems(
      messages,
      undefined,
      true,
      false,
      true,
      undefined,
      undefined,
      [
        { id: "pe-before", eventKind: "schedule", source: "Schedule", summary: "Before", createdAt: "2026-01-01T09:50:00.000Z" },
        { id: "pe-after", eventKind: "schedule", source: "Schedule", summary: "After", createdAt: "2026-01-01T10:15:00.000Z" },
      ],
      false,
    )
    expect(tail.filter((item) => item.kind === "private_event").map((item) => item.event.id)).toEqual(["pe-after"])
  })

  it("collapses consecutive identical private events into a single row with repeatCount and latest timestamp without crossing messages or dates", () => {
    const events = [
      { id: "dup-1", eventKind: "webhook" as const, source: "Sentry", provider: "sentry", summary: "TypeError in ws-do", createdAt: "2026-01-01T10:01:00.000Z" },
      { id: "dup-2", eventKind: "webhook" as const, source: "Sentry", provider: "sentry", summary: "TypeError in ws-do", createdAt: "2026-01-01T10:02:00.000Z" },
      { id: "dup-3", eventKind: "webhook" as const, source: "Sentry", provider: "sentry", summary: "TypeError in ws-do", createdAt: "2026-01-01T10:03:00.000Z" },
      { id: "dup-4", eventKind: "webhook" as const, source: "Sentry", provider: "sentry", summary: "TypeError in ws-do", createdAt: "2026-01-01T10:04:00.000Z" },
      { id: "after-msg", eventKind: "webhook" as const, source: "Sentry", provider: "sentry", summary: "TypeError in ws-do", createdAt: "2026-01-01T10:06:00.000Z" },
      { id: "next-day", eventKind: "webhook" as const, source: "Sentry", provider: "sentry", summary: "TypeError in ws-do", createdAt: "2026-01-02T10:00:00.000Z" },
    ]
    const messages = [
      msg({ id: "m-between", authorId: "bot-1", createdAt: "2026-01-01T10:05:00.000Z" }),
    ]

    const flattened = flattenMessageItems(messages, undefined, false, false, true, undefined, undefined, events, false)
    // 4 consecutive identical events collapse into 1 row instead of triggering a burst fold.
    expect(flattened.some((item) => item.kind === "private_event_fold")).toBe(false)
    const privateRows = flattened.filter((item) => item.kind === "private_event")
    expect(privateRows).toHaveLength(3)
    expect(privateRows[0]).toMatchObject({
      key: "pe:dup-1",
      event: { id: "dup-1", repeatCount: 4, createdAt: "2026-01-01T10:04:00.000Z" },
    })
    expect(privateRows[1]?.event).toMatchObject({ id: "after-msg" })
    expect(privateRows[1]?.event.repeatCount).toBeUndefined()
    expect(privateRows[2]?.event).toMatchObject({ id: "next-day" })
    expect(privateRows[2]?.event.repeatCount).toBeUndefined()
  })

  it("uses compact event-stream spacing and folds 4+ consecutive system messages while respecting newDividerBefore", () => {
    const systemBurst = [
      msg({ id: "sys-1", type: "system", authorName: "gus", content: "Created the group", createdAt: "2026-01-01T10:01:00.000Z" }),
      msg({ id: "sys-2", type: "system", authorName: "gus", content: "Added Alice to the group", createdAt: "2026-01-01T10:02:00.000Z" }),
      msg({ id: "sys-3", type: "system", authorName: "gus", content: "Added Bob to the group", createdAt: "2026-01-01T10:03:00.000Z" }),
      msg({ id: "sys-4", type: "system", authorName: "gus", content: 'Renamed the group to "Crew"', createdAt: "2026-01-01T10:04:00.000Z" }),
      msg({ id: "chat-1", type: "chat", authorId: "u1", authorName: "gus", content: "hello", createdAt: "2026-01-01T10:05:00.000Z" }),
    ]

    const collapsed = flattenMessageItems(systemBurst, undefined, false)
    const fold = collapsed.find((item) => item.kind === "private_event_fold")
    expect(fold).toMatchObject({ groupId: "sys:sys-1", count: 2, expanded: false })
    expect(collapsed.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["sys-3", "sys-4", "chat-1"])

    const expanded = flattenMessageItems(systemBurst, undefined, false, false, true, undefined, new Set(["sys:sys-1"]))
    expect(expanded.find((item) => item.kind === "private_event_fold")).toMatchObject({ groupId: "sys:sys-1", count: 2, expanded: true })
    const expandedMessages = expanded.filter((item) => item.kind === "message")
    expect(expandedMessages.map((item) => item.m.id)).toEqual(["sys-1", "sys-2", "sys-3", "sys-4", "chat-1"])
    expect(expandedMessages[0]).toMatchObject({ paddingTop: 2, paddingBottom: 2 })
    expect(expandedMessages[1]).toMatchObject({ paddingTop: 2, paddingBottom: 2 })
    expect(expandedMessages[3]).toMatchObject({ paddingTop: 2, paddingBottom: 4 })

    // A NewDivider in the middle breaks the burst so unread system events stay visible.
    const withNewDivider = flattenMessageItems(systemBurst, "sys-3", false)
    expect(withNewDivider.some((item) => item.kind === "private_event_fold")).toBe(false)
    expect(withNewDivider.some((item) => item.kind === "divider" && item.newDivider && item.messageId === "sys-3")).toBe(true)
    expect(withNewDivider.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["sys-1", "sys-2", "sys-3", "sys-4", "chat-1"])
  })

  it("folds consecutive same-bot bot_error messages while preserving latest row, date dividers, unread boundaries, below count, and findMessageIndex", () => {
    const errMsg = (id: string, createdAt: string, botId = "bot-1", overrides: Partial<Msg> = {}): Msg => msg({
      id,
      authorId: botId,
      authorName: botId,
      createdAt,
      botError: {
        kind: "bot_error",
        version: 1,
        botId,
        eventId: `ev-${id}`,
        scope: "runtime",
        code: "agy.prompt_failed",
        message: `Error ${id}`,
        model: "gemini-4-neon-high",
        occurredAt: createdAt,
      },
      ...overrides,
    })

    // Single bot_error does not fold.
    const single = flattenMessageItems([errMsg("only", "2026-01-01T10:00:00.000Z")], undefined)
    expect(single.some((item) => item.kind === "bot_error_fold")).toBe(false)

    // Cross-day consecutive same-bot errors fold earlier messages and keep latest visible ungrouped.
    const crossDayMessages = [
      msg({ id: "chat-0", authorId: "bot-1", createdAt: "2026-01-01T09:50:00.000Z" }),
      errMsg("e1", "2026-01-01T10:00:00.000Z"),
      errMsg("e2", "2026-01-01T10:15:00.000Z"),
      errMsg("e3", "2026-01-02T09:00:00.000Z"),
      errMsg("e4", "2026-01-02T11:00:00.000Z"),
    ]
    const collapsed = flattenMessageItems(crossDayMessages, undefined)
    const foldIdx = collapsed.findIndex((item) => item.kind === "bot_error_fold")
    const fold = collapsed[foldIdx]
    expect(fold).toMatchObject({
      kind: "bot_error_fold",
      groupId: "e1",
      count: 3,
      expanded: false,
      hiddenMessageIds: ["e1", "e2", "e3"],
    })
    expect(fold?.kind === "bot_error_fold" && fold.dateRangeLabel).toBeTruthy()
    expect(findMessageIndex(collapsed, "e2")).toBe(foldIdx)
    expect(collapsed.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["chat-0", "e4"])
    const latestRow = collapsed.find((item) => item.kind === "message" && item.m.id === "e4")
    expect(latestRow?.kind === "message" && latestRow.m.grouped).toBe(false)
    // Cross-day collapsed fold keeps standard 8px spacing around the intervening DateDivider.
    expect(fold?.kind === "bot_error_fold" && fold.paddingBottom).toBe(8)
    expect(latestRow?.kind === "message" && latestRow.paddingTop).toBe(8)
    const chat0Idx = collapsed.findIndex((item) => item.kind === "message" && item.m.id === "chat-0")
    expect(computeBelowCount(collapsed, chat0Idx)).toBe(4)

    // Prepending an older error into an already-expanded run preserves expanded state via memberIds matching.
    const prependedExpanded = flattenMessageItems(
      [errMsg("e0", "2026-01-01T09:55:00.000Z"), ...crossDayMessages.slice(1)],
      undefined,
      false,
      false,
      true,
      undefined,
      undefined,
      undefined,
      false,
      new Set(["e1"]),
    )
    expect(prependedExpanded.find((item) => item.kind === "bot_error_fold")).toMatchObject({
      groupId: "e0",
      expanded: true,
      memberIds: ["e0", "e1", "e2", "e3", "e4"],
    })
    expect(prependedExpanded.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["e0", "e1", "e2", "e3", "e4"])

    // Expanding restores every earlier message and keeps total below count identical (4).
    const expanded = flattenMessageItems(crossDayMessages, undefined, false, false, true, undefined, undefined, undefined, false, new Set(["e1"]))
    expect(expanded.find((item) => item.kind === "bot_error_fold")).toMatchObject({
      groupId: "e1",
      count: 3,
      expanded: true,
    })
    expect(expanded.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["chat-0", "e1", "e2", "e3", "e4"])
    const expandedChat0Idx = expanded.findIndex((item) => item.kind === "message" && item.m.id === "chat-0")
    expect(computeBelowCount(expanded, expandedChat0Idx)).toBe(4)

    // Unread boundary collapses ALL read errors directly above NewDivider into a single fold pill,
    // while keeping the latest unread error card visible below NewDivider.
    const withUnread = flattenMessageItems(crossDayMessages, "e3")
    const foldsWithUnread = withUnread.filter((item) => item.kind === "bot_error_fold")
    expect(foldsWithUnread).toHaveLength(2)
    expect(foldsWithUnread[0]).toMatchObject({ groupId: "e1", count: 2, collapseAll: true, hiddenMessageIds: ["e1", "e2"] })
    expect(foldsWithUnread[1]).toMatchObject({ groupId: "e3", count: 1, hiddenMessageIds: ["e3"] })
    expect(foldsWithUnread[1]?.collapseAll).toBeUndefined()
    expect(foldsWithUnread[1]?.dateRangeLabel).toBeUndefined()
    expect(withUnread.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["chat-0", "e4"])
    const newDivIdx = withUnread.findIndex((item) => item.kind === "divider" && item.newDivider && item.messageId === "e3")
    const unreadFoldIdx = withUnread.findIndex((item) => item.kind === "bot_error_fold" && item.groupId === "e3")
    expect(newDivIdx).toBeGreaterThan(-1)
    expect(unreadFoldIdx).toBe(newDivIdx + 1)
    expect(findMessageIndex(withUnread, "e2")).toBe(withUnread.findIndex((item) => item.kind === "bot_error_fold" && item.groupId === "e1"))
    expect(findMessageIndex(withUnread, "e3")).toBe(unreadFoldIdx)

    // Expanding the collapsed-all read run restores all read errors above NewDivider;
    // expanding the unread run keeps NewDivider above the fold without duplicating it on the first message.
    const expandedUnread = flattenMessageItems(crossDayMessages, "e3", false, false, true, undefined, undefined, undefined, false, new Set(["e1", "e3"]))
    expect(expandedUnread.filter((item) => item.kind === "divider" && item.newDivider)).toHaveLength(1)
    expect(expandedUnread.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["chat-0", "e1", "e2", "e3", "e4"])

    // Read run directly above NewDivider on a new date inserts its DateDivider before the collapseAll pill.
    const readRunNewDate = flattenMessageItems([
      errMsg("r1", "2026-01-01T10:00:00.000Z"),
      errMsg("r2", "2026-01-01T10:05:00.000Z"),
      msg({ id: "u1", authorId: "bot-1", createdAt: "2026-01-02T10:00:00.000Z" }),
    ], "u1")
    const readDateIdx = readRunNewDate.findIndex((item) => item.kind === "divider" && !item.newDivider)
    const readFoldIdx = readRunNewDate.findIndex((item) => item.kind === "bot_error_fold")
    expect(readDateIdx).toBeGreaterThan(-1)
    expect(readFoldIdx).toBe(readDateIdx + 1)
    expect(readRunNewDate[readFoldIdx]).toMatchObject({ count: 2, collapseAll: true, hiddenMessageIds: ["r1", "r2"] })

    // Same-day run puts DateDivider before the fold row with no dateRangeLabel.
    const sameDay = flattenMessageItems([
      errMsg("sd1", "2026-01-01T10:00:00.000Z"),
      errMsg("sd2", "2026-01-01T10:10:00.000Z"),
    ], undefined)
    const sdDateIdx = sameDay.findIndex((item) => item.kind === "divider" && item.dateLabel)
    const sdFoldIdx = sameDay.findIndex((item) => item.kind === "bot_error_fold")
    expect(sdDateIdx).toBeGreaterThan(-1)
    expect(sdFoldIdx).toBe(sdDateIdx + 1)
    expect(sameDay[sdFoldIdx]?.kind === "bot_error_fold" && sameDay[sdFoldIdx].dateRangeLabel).toBeUndefined()

    // Same-day expanded run also keeps DateDivider above the fold row.
    const sameDayExpanded = flattenMessageItems([
      errMsg("sd1", "2026-01-01T10:00:00.000Z"),
      errMsg("sd2", "2026-01-01T10:10:00.000Z"),
    ], undefined, false, false, true, undefined, undefined, undefined, false, new Set(["sd1"]))
    expect(sameDayExpanded.filter((item) => item.kind === "divider")).toHaveLength(1)

    // Different bots, pinned/unfoldable, reacted, replied, threaded, or private-event-separated errors never merge.
    const mixed = flattenMessageItems(
      [
        errMsg("b1a", "2026-01-01T10:00:00.000Z", "bot-1"),
        errMsg("b1b", "2026-01-01T10:01:00.000Z", "bot-1", { reactions: [{ emoji: "👀", count: 1, me: true, userIds: ["u1"] }] }),
        errMsg("b2a", "2026-01-01T10:02:00.000Z", "bot-2"),
        errMsg("b1c", "2026-01-01T10:03:00.000Z", "bot-1"),
        errMsg("b1d", "2026-01-01T10:05:00.000Z", "bot-1"),
      ],
      undefined,
      false,
      false,
      true,
      undefined,
      undefined,
      [{ id: "pe-mid", eventKind: "schedule", source: "Schedule", summary: "Tick", createdAt: "2026-01-01T10:04:00.000Z" }],
      false,
      undefined,
      new Set(["b1c"]),
    )
    expect(mixed.some((item) => item.kind === "bot_error_fold")).toBe(false)
    expect(mixed.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["b1a", "b1b", "b2a", "b1c", "b1d"])
  })

  it("hides ordinary soft-deleted messages completely while keeping threaded tombstones ungrouped", () => {
    const rows = flattenMessageItems([
      msg({ id: "m1", createdAt: "2026-01-01T10:00:00.000Z" }),
      msg({ id: "m2", createdAt: "2026-01-01T10:00:30.000Z", content: "", deletedAt: "2026-01-01T10:01:00.000Z" }),
      msg({ id: "m3", createdAt: "2026-01-01T10:01:00.000Z" }),
      msg({
        id: "m4",
        createdAt: "2026-01-01T10:01:30.000Z",
        content: "",
        deletedAt: "2026-01-01T10:02:00.000Z",
        thread: { id: "th_4", name: null, messageCount: 2, lastReplyAt: "2026-01-01T10:01:45.000Z" },
      }),
      msg({ id: "m5", createdAt: "2026-01-01T10:02:00.000Z" }),
    ], undefined).filter((item) => item.kind === "message")

    expect(rows.map((item) => item.m.id)).toEqual(["m1", "m3", "m4", "m5"])
    // m3 groups with m1 after ordinary m2 disappears; threaded tombstone m4 breaks grouping on both sides.
    expect(rows.map((item) => item.m.grouped)).toEqual([false, true, false, false])
  })

  it("never groups approval cards into adjacent owner messages even when authorId matches within the group window", () => {
    const rows = flattenMessageItems([
      msg({ id: "owner-prompt", authorId: "u_owner", createdAt: "2026-01-01T10:00:00.000Z", content: "Create a bot like you" }),
      msg({
        id: "approval-card",
        authorId: "u_owner",
        createdAt: "2026-01-01T10:00:20.000Z",
        content: "Request to create 1 bot",
        botCreation: {
          requestId: "req_1",
          requesterId: "u_owner",
          ownerUserId: "u_owner",
          status: "pending",
          createdAt: "2026-01-01T10:00:20.000Z",
          resolvedAt: null,
          bots: [{
            itemId: "item_1",
            name: "Mira",
            description: "Helper bot",
            reason: "Requested by owner",
            machineId: "mach_1",
            machineName: "MacBook",
            backendId: "antigravity",
            model: "gemini-4-neon",
            reasoningEffort: "high",
            createdBot: null,
          }],
        },
      }),
      msg({ id: "owner-followup", authorId: "u_owner", createdAt: "2026-01-01T10:00:40.000Z", content: "Looks good" }),
    ], undefined).filter((item) => item.kind === "message")

    expect(rows.map((item) => item.m.id)).toEqual(["owner-prompt", "approval-card", "owner-followup"])
    expect(rows.map((item) => item.m.grouped)).toEqual([false, false, false])
  })

  it("treats botMemoryUpdate messages as muted events that never group with adjacent bot chat messages and fold long runs", () => {
    const memoryEmbed = {
      kind: "bot_memory_updated" as const,
      version: 1 as const,
      botId: "bot-1",
      eventId: "ev-mem-list-1",
      occurredAt: "2026-01-01T10:00:10.000Z",
      memoryChanged: true,
      addedLines: 1,
      removedLines: 0,
      piiFiltered: false,
      truncated: false,
      sections: [{ section: "Rules", changes: [{ op: "added" as const, text: "- Keep it short" }] }],
      experiences: [],
    }
    const adjacent = flattenMessageItems([
      msg({ id: "b1", authorId: "bot-1", createdAt: "2026-01-01T10:00:00.000Z", content: "Got it." }),
      msg({ id: "mem1", authorId: "bot-1", createdAt: "2026-01-01T10:00:10.000Z", content: "Updated memory (1 line)", botMemoryUpdate: memoryEmbed }),
      msg({ id: "b2", authorId: "bot-1", createdAt: "2026-01-01T10:00:20.000Z", content: "Anything else?" }),
    ], undefined).filter((item) => item.kind === "message")

    expect(adjacent.map((item) => item.m.id)).toEqual(["b1", "mem1", "b2"])
    expect(adjacent.map((item) => item.m.grouped)).toEqual([false, false, false])

    const folded = flattenMessageItems([
      msg({ id: "m1", authorId: "bot-1", createdAt: "2026-01-01T10:01:00.000Z", content: "Updated memory (1 line)", botMemoryUpdate: memoryEmbed }),
      msg({ id: "m2", authorId: "bot-1", createdAt: "2026-01-01T10:02:00.000Z", content: "Updated memory (1 line)", botMemoryUpdate: memoryEmbed }),
      msg({ id: "m3", authorId: "bot-1", createdAt: "2026-01-01T10:03:00.000Z", content: "Updated memory (1 line)", botMemoryUpdate: memoryEmbed }),
      msg({ id: "m4", authorId: "bot-1", createdAt: "2026-01-01T10:04:00.000Z", content: "Updated memory (1 line)", botMemoryUpdate: memoryEmbed }),
    ], undefined)
    expect(folded.find((item) => item.kind === "private_event_fold")).toMatchObject({ groupId: "sys:m1", count: 2, expanded: false })
    expect(folded.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["m3", "m4"])

    // Expanding by any folded member id (jumpTo / scrollToMessageId) reveals all rows.
    const revealedByMember = flattenMessageItems([
      msg({ id: "m1", authorId: "bot-1", createdAt: "2026-01-01T10:01:00.000Z", content: "Updated memory (1 line)", botMemoryUpdate: memoryEmbed }),
      msg({ id: "m2", authorId: "bot-1", createdAt: "2026-01-01T10:02:00.000Z", content: "Updated memory (1 line)", botMemoryUpdate: memoryEmbed }),
      msg({ id: "m3", authorId: "bot-1", createdAt: "2026-01-01T10:03:00.000Z", content: "Updated memory (1 line)", botMemoryUpdate: memoryEmbed }),
      msg({ id: "m4", authorId: "bot-1", createdAt: "2026-01-01T10:04:00.000Z", content: "Updated memory (1 line)", botMemoryUpdate: memoryEmbed }),
    ], undefined, false, false, true, undefined, new Set(["sys:m2"]))
    expect(revealedByMember.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["m1", "m2", "m3", "m4"])

    // Inbox disables private-event folding so >=4 consecutive unread memory updates are never dropped.
    const unfoldedForInbox = flattenMessageItems([
      msg({ id: "m1", authorId: "bot-1", createdAt: "2026-01-01T10:01:00.000Z", content: "Updated memory (1 line)", botMemoryUpdate: memoryEmbed }),
      msg({ id: "m2", authorId: "bot-1", createdAt: "2026-01-01T10:02:00.000Z", content: "Updated memory (1 line)", botMemoryUpdate: memoryEmbed }),
      msg({ id: "m3", authorId: "bot-1", createdAt: "2026-01-01T10:03:00.000Z", content: "Updated memory (1 line)", botMemoryUpdate: memoryEmbed }),
      msg({ id: "m4", authorId: "bot-1", createdAt: "2026-01-01T10:04:00.000Z", content: "Updated memory (1 line)", botMemoryUpdate: memoryEmbed }),
    ], undefined, false, false, false, undefined, undefined, undefined, false, undefined, undefined, true)
    expect(unfoldedForInbox.some((item) => item.kind === "private_event_fold")).toBe(false)
    expect(unfoldedForInbox.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["m1", "m2", "m3", "m4"])
    expect(folded.find((item) => item.kind === "private_event_fold")).toMatchObject({
      hiddenMessageIds: ["m1", "m2"],
    })
  })

  it("collapses tail background private_event runs into one stable fold row with zero visible tail swaps", () => {
    const baseMessages = [
      msg({ id: "c1", authorId: "bot-1", createdAt: "2026-01-01T10:00:00.000Z", content: "Done." }),
    ]
    const makeEv = (n: number) => ({
      id: `tail-pe-${n}`,
      eventKind: "schedule" as const,
      source: "Schedule",
      summary: `Background job ${n}`,
      createdAt: `2026-01-01T10:${String(n).padStart(2, "0")}:00.000Z`,
    })

    // 1 tail event stays a single compact row.
    const one = flattenMessageItems(
      baseMessages, undefined, false, false, true, undefined, undefined, [makeEv(1)], false,
    )
    expect(one.filter((item) => item.kind === "private_event")).toHaveLength(1)
    expect(one.some((item) => item.kind === "private_event_fold")).toBe(false)

    // 2..20 tail background events collapse into a single stable fold pill (VISIBLE_TAIL = 0, collapseAll = true).
    const two = flattenMessageItems(
      baseMessages, undefined, false, false, true, undefined, undefined, [makeEv(1), makeEv(2)], false,
    )
    const twenty = flattenMessageItems(
      baseMessages, undefined, false, false, true, undefined, undefined,
      Array.from({ length: 20 }, (_, i) => makeEv(i + 1)), false,
    )
    expect(two.filter((item) => item.kind === "private_event")).toHaveLength(0)
    expect(twenty.filter((item) => item.kind === "private_event")).toHaveLength(0)
    expect(two.length).toBe(one.length)
    expect(twenty.length).toBe(two.length)
    expect(two.at(-1)).toMatchObject({
      kind: "private_event_fold",
      key: "private-event-fold:tail-pe-1",
      groupId: "tail-pe-1",
      count: 2,
      collapseAll: true,
      expanded: false,
      paddingTop: 4,
      paddingBottom: 4,
    })
    expect(twenty.at(-1)).toMatchObject({
      kind: "private_event_fold",
      key: "private-event-fold:tail-pe-1",
      groupId: "tail-pe-1",
      count: 20,
      collapseAll: true,
      expanded: false,
      paddingTop: 4,
      paddingBottom: 4,
    })

    // Expanding reveals all tail background events in chronological order.
    const expanded = flattenMessageItems(
      baseMessages, undefined, false, false, true, undefined,
      new Set(["tail-pe-1"]), [makeEv(1), makeEv(2), makeEv(3)], false,
    )
    expect(expanded.filter((item) => item.kind === "private_event").map((item) => item.event.id)).toEqual([
      "tail-pe-1", "tail-pe-2", "tail-pe-3",
    ])
  })
})
