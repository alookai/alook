import { beforeEach, describe, it, expect, vi } from "vitest"
import type { Member } from "@/lib/community/models/people"
import {
  buildCommunityMentionExtension as buildMention,
  orderMembersByRecentSpeakers,
  rankMentionItems,
  detectMentionType,
  EMPTY_MENTION_STATE,
  type MentionContext,
  type MentionPopupState,
} from "./mention-extension"

import type { Editor } from "@tiptap/react"

const editor = { isFocused: true, isDestroyed: false } as Editor
const editorRef: { current: Editor | null } = { current: editor }
const canSuggest = (candidate: Editor) => candidate === editorRef.current && candidate.isFocused && !candidate.isDestroyed
const buildCommunityMentionExtension = (options: Omit<Parameters<typeof buildMention>[0], "editorRef" | "canSuggest">) =>
  buildMention({ ...options, editorRef, canSuggest })
beforeEach(() => { editorRef.current = editor; editor.isFocused = true })

// A member must carry a discriminator to appear in the popup (disc-less members
// are filtered out), so the helper defaults one. Labels are always tagged now.
const member = (id: string, name: string, discriminator = "0000"): Member => ({
  id,
  userId: id,
  name,
  discriminator,
  avatar: name[0],
  status: "online",
  sub: name,
  role: "member",
})

describe("orderMembersByRecentSpeakers", () => {
  const roster = [
    member("u1", "Alice"),
    member("u2", "Bob"),
    member("u3", "Carol"),
    member("u4", "Dave"),
  ]

  it("orders recent channel speakers newest-first while preserving original order for non-speakers", () => {
    const ordered = orderMembersByRecentSpeakers(roster, [
      { authorId: "u2", type: "chat" },
      { authorId: "u4", type: "chat" },
      { authorId: "u2", type: "question" },
      { authorId: "u3", type: "system" },
      { authorId: "unknown-user", type: "chat" },
    ])
    expect(ordered.map((m) => m.userId)).toEqual(["u2", "u4", "u1", "u3"])
  })

  it("keeps referential stability when messages are empty, have no matching speakers, or already match order", () => {
    expect(orderMembersByRecentSpeakers(roster, [])).toBe(roster)
    expect(orderMembersByRecentSpeakers(roster, [{ authorId: "u3", type: "system" }])).toBe(roster)
    expect(
      orderMembersByRecentSpeakers(roster, [
        { authorId: "u2", type: "chat" },
        { authorId: "u1", type: "chat" },
      ]),
    ).toBe(roster)
  })

  it("preserves recent-speaker priority inside rankMentionItems for both empty and filtered queries", () => {
    const filteredRoster = [
      member("u1", "Alice"),
      member("u2", "Albert"),
      member("u3", "Mal"),
      member("u4", "Alba"),
    ]
    const ordered = orderMembersByRecentSpeakers(filteredRoster, [
      { authorId: "u3", type: "chat" },
      { authorId: "u4", type: "chat" },
    ])
    expect(rankMentionItems(ordered, "channel", "").map((i) => i.id)).toEqual([
      "everyone",
      "u4",
      "u3",
      "u1",
      "u2",
    ])
    expect(rankMentionItems(ordered, "channel", "al").map((i) => i.id)).toEqual([
      "u4",
      "u1",
      "u2",
      "u3",
    ])
  })
})

describe("rankMentionItems", () => {
  const roster = [
    member("u1", "Alice"),
    member("u2", "Albert"),
    member("u3", "Bob"),
    member("u4", "Heath"),
  ]

  it("puts everyone at the top in channel context with empty query", () => {
    // @here was removed; @everyone is the only
    // virtual mention item now.
    const items = rankMentionItems(roster, "channel", "")
    expect(items[0].id).toBe("everyone")
    expect(items.some((i) => i.id === "here")).toBe(false)
  })

  it("includes everyone (not here) in thread context", () => {
    const items = rankMentionItems(roster, "thread", "")
    expect(items.some((i) => i.id === "everyone")).toBe(true)
    expect(items.some((i) => i.id === "here")).toBe(false)
  })

  it("returns no items in DM context — popover is disabled entirely", () => {
    expect(rankMentionItems(roster, "dm", "")).toEqual([])
    expect(rankMentionItems(roster, "dm", "al")).toEqual([])
  })

  it("filters everyone in by prefix", () => {
    const ids = rankMentionItems(roster, "channel", "ev").map((i) => i.id)
    expect(ids).toContain("everyone")
    expect(ids).not.toContain("here")
  })

  it("no longer surfaces a 'here' virtual row for the 'he' prefix — only member 'Heath' matches", () => {
    const items = rankMentionItems(roster, "channel", "he")
    const ids = items.map((i) => i.id)
    // @here is gone — the only "he" match is member Heath.
    expect(ids).not.toContain("here")
    expect(ids).not.toContain("everyone")
    expect(ids).toContain("u4")
  })

  it("ranks member prefix matches before substring matches", () => {
    const items = rankMentionItems(roster, "channel", "al")
    const memberOrder = items.filter((i) => i.kind === "member").map((i) => i.label)
    // Alice and Albert start with "al"; no substring-only members in this set.
    // Labels are always tagged with the member's discriminator now.
    expect(memberOrder.slice(0, 2).sort()).toEqual(["Albert#0000", "Alice#0000"])
  })

  it("returns the complete roster without the former 8-item cap", () => {
    const many = Array.from({ length: 50 }, (_, i) => member(`u${i}`, `User${i}`))
    expect(rankMentionItems(many, "channel", "").length).toBe(51)
  })

  it("accepts a full Member[] with role/userId fields — ranking invariants unchanged", () => {
    // Sanity: rankMentionItems only reads id/name/avatar/status. Passing a
    // roster with the additional Member fields (`userId`, `role`, `sub`) must
    // still rank virtual → prefix → substring.
    const memberRoster: Member[] = [
      { id: "m_alice", userId: "u_alice", name: "Alice", discriminator: "0001", avatar: "A", status: "online", sub: "eng", role: "admin" },
      { id: "m_bob", userId: "u_bob", name: "Bob", discriminator: "0002", avatar: "B", status: "offline", sub: "", role: "member" },
      { id: "m_alba", userId: "u_alba", name: "Alba", discriminator: "0003", avatar: "A", status: "online", sub: "", role: "owner" },
    ]
    const items = rankMentionItems(memberRoster, "channel", "al")
    // The @everyone virtual item is gated by prefix on the query — "al" filters it out.
    expect(items.some((i) => i.id === "everyone")).toBe(false)
    const memberIds = items.filter((i) => i.kind === "member").map((i) => i.id)
    expect(memberIds).toEqual(["m_alice", "m_alba"])
  })

  it("preserves virtual → prefix → substring order on a non-empty Member[]", () => {
    const memberRoster: Member[] = [
      { id: "m_al", userId: "u_al", name: "Alberta", discriminator: "0001", avatar: "A", status: "online", sub: "", role: "member" },
      { id: "m_mal", userId: "u_mal", name: "Mallory", discriminator: "0002", avatar: "M", status: "online", sub: "", role: "member" },
    ]
    const items = rankMentionItems(memberRoster, "channel", "")
    // Empty query — @everyone leads (the sole virtual item; @here removed),
    // then all members (starts-with branch fires for empty query too).
    expect(items[0].id).toBe("everyone")
    expect(items[1].id).toBe("m_al")
    expect(items[2].id).toBe("m_mal")
  })

  it("omits @everyone in work context while keeping bot member suggestions with name#discriminator", () => {
    const botRoster: Member[] = [
      { id: "bot_evan", userId: "bot_evan", name: "Evan You", discriminator: "6524", avatar: "E", avatarVersion: 0, status: "online", sub: "", role: "member", kind: "bot" },
      { id: "bot_alli", userId: "bot_alli", name: "Alli", discriminator: "6011", avatar: "A", avatarVersion: 0, status: "offline", sub: "", role: "member", kind: "bot" },
    ]
    const items = rankMentionItems(botRoster, "work", "")
    expect(items.some((i) => i.kind !== "member")).toBe(false)
    expect(items.map((i) => i.label)).toEqual(["Evan You#6524", "Alli#6011"])
  })

  it("omits @everyone in dm-contacts context while preserving recency-ordered contacts", () => {
    const contactRoster: Member[] = [
      { id: "u_evan", userId: "u_evan", name: "Evan You", discriminator: "6524", avatar: "E", avatarVersion: 0, status: "online", sub: "", role: "member", kind: "bot" },
      { id: "u_cecilia", userId: "u_cecilia", name: "Cecilia", discriminator: "7971", avatar: "C", avatarVersion: 0, status: "online", sub: "", role: "member", kind: "bot" },
      { id: "u_everett", userId: "u_everett", name: "Everett", discriminator: "1234", avatar: "E", avatarVersion: 0, status: "offline", sub: "", role: "member", kind: "human" },
    ]
    const emptyQuery = rankMentionItems(contactRoster, "dm-contacts", "")
    expect(emptyQuery.some((i) => i.kind !== "member")).toBe(false)
    expect(emptyQuery.map((i) => i.label)).toEqual(["Evan You#6524", "Cecilia#7971", "Everett#1234"])

    const filtered = rankMentionItems(contactRoster, "dm-contacts", "ev")
    expect(filtered.some((i) => i.kind !== "member")).toBe(false)
    expect(filtered.map((i) => i.label)).toEqual(["Evan You#6524", "Everett#1234"])
  })

  it("carries the stable userId separately from the membership row id — so the popover avatar seed matches every other surface", () => {
    // Regression: the mention popover seeded its <Avatar> from the membership
    // row id while every other surface (member list, DMs, profile card) seeds
    // from the user id, so the same person rendered a different shape avatar in
    // the popover. The mention item must expose `userId` for the avatar seed,
    // while `id` stays the membership row id (used for #0042 disambiguation and
    // mention serialization). Fixture deliberately keeps id !== userId.
    const memberRoster: Member[] = [
      { id: "m_row", userId: "u_person", name: "Alice", discriminator: "0001", avatar: "A", status: "online", sub: "", role: "member" },
    ]
    const item = rankMentionItems(memberRoster, "channel", "al").find((i) => i.kind === "member")!
    expect(item.id).toBe("m_row")
    expect((item as { userId: string }).userId).toBe("u_person")
  })

  it("exposes name and discriminator separately so the popover can mute the tag", () => {
    // The row displays `name` + a muted `#discriminator` span, but `label` must
    // stay the concatenated `name#discriminator` token used for insertion.
    const memberRoster: Member[] = [
      { id: "m_row", userId: "u_person", name: "Alice", discriminator: "0042", avatar: "A", status: "online", sub: "", role: "member" },
    ]
    const item = rankMentionItems(memberRoster, "channel", "al").find((i) => i.kind === "member")! as { name: string; discriminator: string; label: string }
    expect(item.name).toBe("Alice")
    expect(item.discriminator).toBe("0042")
    expect(item.label).toBe("Alice#0042")
  })

  it("ranks substring members after prefix members", () => {
    const memberRoster: Member[] = [
      { id: "m_al", userId: "u_al", name: "Alberta", discriminator: "0001", avatar: "A", status: "online", sub: "", role: "member" },
      { id: "m_mal", userId: "u_mal", name: "Mallory", discriminator: "0002", avatar: "M", status: "online", sub: "", role: "member" },
    ]
    const items = rankMentionItems(memberRoster, "channel", "al")
    // "Alberta" prefix-matches "al"; "Mallory" substring-matches. Prefix wins.
    const memberIds = items.filter((i) => i.kind === "member").map((i) => i.id)
    expect(memberIds).toEqual(["m_al", "m_mal"])
  })

  it("always tags a member's label with its discriminator", () => {
    const dupes = [
      member("u1", "Alex", "0001"),
      member("u2", "Alex", "0002"),
      member("u3", "Bob", "0003"),
    ]
    const items = rankMentionItems(dupes, "channel", "al")
    const labels = items.filter((i) => i.kind === "member").map((i) => i.label)
    expect(labels.sort()).toEqual(["Alex#0001", "Alex#0002"])
  })

  it("tags even a unique name — the discriminator is always present", () => {
    const mixed = [
      member("u1", "Alex", "0001"),
      member("u2", "Alex", "0002"),
      member("u3", "Bob", "0003"),
    ]
    const items = rankMentionItems(mixed, "channel", "")
    const bob = items.find((i) => i.kind === "member" && i.id === "u3")
    expect(bob?.label).toBe("Bob#0003")
  })

  it("filters out a member with no discriminator — it can't produce a valid mention", () => {
    // `Member.discriminator` is required at the type level, but the runtime
    // filter is defense-in-depth against a malformed/legacy payload. The cast
    // deliberately constructs a disc-less member to exercise that guard.
    const noDisc: Member[] = [
      { id: "u1", userId: "u1", name: "Alex", avatar: "A", status: "online", sub: "", role: "member" } as Member,
      member("u2", "Alex", "0002"),
    ]
    const items = rankMentionItems(noDisc, "channel", "")
    const labels = items.filter((i) => i.kind === "member").map((i) => i.label)
    expect(labels).toEqual(["Alex#0002"])
  })
})

// Reach into the extension the same way the composer does — read
// `configuration.suggestion.items` off the configured node. This exercises
// the exact callback the Composer wires to tiptap, without spinning up a
// browser environment (this repo's vitest runs under node).
function getItemsCallback(
  ext: ReturnType<typeof buildCommunityMentionExtension>,
): (props: { query: string }) => unknown[] {
  const config = (ext as unknown as { config: { addOptions?: () => { suggestion?: { items?: unknown } } } }).config
  const opts = config.addOptions?.() ?? (ext as unknown as { options?: { suggestion?: { items?: unknown } } }).options
  const items = (opts?.suggestion as { items: (props: { query: string }) => unknown[] } | undefined)?.items
  if (!items) throw new Error("suggestion.items not found")
  return (props) => items({ ...props, editor } as never)
}

function getAllowCallback(
  ext: ReturnType<typeof buildCommunityMentionExtension>,
): () => boolean {
  const config = (ext as unknown as { config: { addOptions?: () => { suggestion?: { allow?: unknown } } } }).config
  const opts = config.addOptions?.() ?? (ext as unknown as { options?: { suggestion?: { allow?: unknown } } }).options
  const allow = (opts?.suggestion as { allow: () => boolean } | undefined)?.allow
  if (!allow) throw new Error("suggestion.allow not found")
  return () => allow({ editor } as never)
}

type MentionRenderProps = {
  items?: MentionPopupState["items"]
  query?: string
  command: (props: { id: string; label: string }) => void
  clientRect?: (() => DOMRect | null) | null
}

type MentionRenderCallbacks = {
  onStart: (props: MentionRenderProps) => void
  onUpdate: (props: MentionRenderProps) => void
  onKeyDown: (props: { event: KeyboardEvent }) => boolean
  onExit: () => void
}

function getRenderCallbacks(
  ext: ReturnType<typeof buildCommunityMentionExtension>,
): MentionRenderCallbacks {
  const config = (ext as unknown as {
    config: { addOptions?: () => { suggestion?: { render?: unknown } } }
  }).config
  const opts =
    config.addOptions?.() ??
    (ext as unknown as { options?: { suggestion?: { render?: unknown } } }).options
  const render = opts?.suggestion?.render as (() => MentionRenderCallbacks) | undefined
  if (!render) throw new Error("suggestion.render not found")
  const callbacks = render()
  return {
    onStart: (props) => callbacks.onStart({ ...props, editor } as never),
    onUpdate: (props) => callbacks.onUpdate({ ...props, editor } as never),
    onKeyDown: (props) => callbacks.onKeyDown({ ...props, view: editor.view } as never),
    onExit: () => callbacks.onExit({ editor } as never),
  }
}

function keyboardEvent(key: string, isComposing = false) {
  return {
    key,
    isComposing,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  } as unknown as KeyboardEvent
}

// Same access pattern as `getItemsCallback` above — reach into the configured
// `renderText`/`renderHTML` options rather than the tag's declared defaults.
type RenderNodeProps = {
  options?: { HTMLAttributes?: Record<string, unknown> }
  node: { attrs: { label?: string | null; id?: string | null } }
}

function getRenderFns(ext: ReturnType<typeof buildCommunityMentionExtension>): {
  renderText: (props: RenderNodeProps) => string
  renderHTML: (props: RenderNodeProps) => unknown
} {
  const config = (ext as unknown as {
    config: { addOptions?: () => { renderText?: unknown; renderHTML?: unknown } }
  }).config
  const opts =
    config.addOptions?.() ??
    (ext as unknown as { options?: { renderText?: unknown; renderHTML?: unknown } }).options
  const renderText = opts?.renderText as ((props: RenderNodeProps) => string) | undefined
  const renderHTML = opts?.renderHTML as ((props: RenderNodeProps) => unknown) | undefined
  if (!renderText || !renderHTML) throw new Error("renderText/renderHTML not found")
  return { renderText, renderHTML }
}

describe("buildCommunityMentionExtension — renderText/renderHTML", () => {
  const build = () =>
    buildCommunityMentionExtension({
      membersRef: { current: [] as Member[] },
      contextRef: { current: "channel" as MentionContext },
      popupRef: { current: EMPTY_MENTION_STATE as MentionPopupState },
      setPopup: () => { },
    })

  it("renderText keeps the full disambiguated label — the server needs #0042 to resolve exactly", () => {
    const { renderText } = getRenderFns(build())
    expect(renderText({ node: { attrs: { label: "Alex#0002", id: "m1" } } })).toBe("@Alex#0002")
  })

  it("renderHTML strips the discriminator — the in-editor chip never shows the number", () => {
    const { renderHTML } = getRenderFns(build())
    const spec = renderHTML({ options: { HTMLAttributes: {} }, node: { attrs: { label: "Alex#0002", id: "m1" } } })
    expect(spec).toEqual(["span", {}, "@Alex"])
  })

  it("renderHTML leaves a bare (non-colliding) label untouched", () => {
    const { renderHTML } = getRenderFns(build())
    const spec = renderHTML({ options: { HTMLAttributes: {} }, node: { attrs: { label: "Bob", id: "m2" } } })
    expect(spec).toEqual(["span", {}, "@Bob"])
  })

  it("renderHTML falls back to id when label is missing", () => {
    const { renderHTML } = getRenderFns(build())
    const spec = renderHTML({ options: { HTMLAttributes: {} }, node: { attrs: { label: null, id: "m3" } } })
    expect(spec).toEqual(["span", {}, "@m3"])
  })
})

describe("buildCommunityMentionExtension — suggestion.allow callback", () => {
  it("reads the live context ref and disables the TipTap lifecycle in DMs and empty dm-contacts", () => {
    const membersRef = { current: [] as Member[] }
    const contextRef = { current: "channel" as MentionContext }
    const ext = buildCommunityMentionExtension({
      membersRef,
      contextRef,
      popupRef: { current: EMPTY_MENTION_STATE as MentionPopupState },
      setPopup: () => { },
    })
    const allow = getAllowCallback(ext)

    expect(allow()).toBe(true)
    contextRef.current = "thread"
    expect(allow()).toBe(true)
    contextRef.current = "dm"
    expect(allow()).toBe(false)
    contextRef.current = "dm-contacts"
    expect(allow()).toBe(false)
    membersRef.current = [member("u1", "Evan You", "6524")]
    expect(allow()).toBe(true)
    contextRef.current = "channel"
    expect(allow()).toBe(true)
  })
})

describe("buildCommunityMentionExtension — suggestion.items callback", () => {
  it("fires onSearchMembersRef.current with the current query on each items() call", () => {
    const membersRef = { current: [] as Member[] }
    const contextRef = { current: "channel" as MentionContext }
    const popupRef = { current: EMPTY_MENTION_STATE as MentionPopupState }
    const onSearchMembersRef = { current: vi.fn() as ((q: string) => void) | undefined }
    const queryRef = { current: "" }
    const ext = buildCommunityMentionExtension({
      membersRef,
      contextRef,
      popupRef,
      setPopup: () => { },
      onSearchMembersRef,
      queryRef,
    })
    const items = getItemsCallback(ext)
    items({ query: "al" })
    items({ query: "alb" })
    const mock = onSearchMembersRef.current as unknown as ReturnType<typeof vi.fn>
    expect(mock).toHaveBeenCalledTimes(2)
    expect(mock).toHaveBeenNthCalledWith(1, "al")
    expect(mock).toHaveBeenNthCalledWith(2, "alb")
  })

  it("updates the shared queryRef.current on each items() call", () => {
    const membersRef = { current: [] as Member[] }
    const contextRef = { current: "channel" as MentionContext }
    const popupRef = { current: EMPTY_MENTION_STATE as MentionPopupState }
    const queryRef = { current: "" }
    const ext = buildCommunityMentionExtension({
      membersRef,
      contextRef,
      popupRef,
      setPopup: () => { },
      queryRef,
    })
    const items = getItemsCallback(ext)
    items({ query: "hi" })
    expect(queryRef.current).toBe("hi")
    items({ query: "hello" })
    expect(queryRef.current).toBe("hello")
  })

  it("does not update query state, search remotely, or rank stale members in a DM", () => {
    const membersRef = { current: [member("m1", "Alice")] as Member[] }
    const contextRef = { current: "dm" as MentionContext }
    const popupRef = { current: EMPTY_MENTION_STATE as MentionPopupState }
    const search = vi.fn()
    const queryRef = { current: "channel-query" }
    const ext = buildCommunityMentionExtension({
      membersRef,
      contextRef,
      popupRef,
      setPopup: () => { },
      onSearchMembersRef: { current: search },
      queryRef,
    })
    const items = getItemsCallback(ext)
    expect(items({ query: "anything" })).toEqual([])
    expect(queryRef.current).toBe("channel-query")
    expect(search).not.toHaveBeenCalled()
  })

  it("returns the ranked items straight from rankMentionItems for the live refs", () => {
    const membersRef = {
      current: [member("m1", "Alice"), member("m2", "Bob")] as Member[],
    }
    const contextRef = { current: "channel" as MentionContext }
    const popupRef = { current: EMPTY_MENTION_STATE as MentionPopupState }
    const ext = buildCommunityMentionExtension({
      membersRef,
      contextRef,
      popupRef,
      setPopup: () => { },
    })
    const items = getItemsCallback(ext)
    // Live refs — mutate the roster after the extension is built. items()
    // must see the new value on next call (this is the whole point of the
    // ref-based design).
    membersRef.current = [member("m1", "Alice"), member("m2", "Bob"), member("m3", "Alba")]
    const result = items({ query: "al" }) as { id: string; kind: string }[]
    const memberIds = result.filter((r) => r.kind === "member").map((r) => r.id)
    expect(memberIds).toEqual(["m1", "m3"])
  })
})

describe("buildCommunityMentionExtension — suggestion.render callbacks", () => {
  function setup(queryRef?: { current: string }) {
    let popup: MentionPopupState = EMPTY_MENTION_STATE
    const popupRef = { current: popup }
    const contextRef = { current: "channel" as MentionContext }
    const search = vi.fn()
    const setPopup = (
      next: MentionPopupState | ((cur: MentionPopupState) => MentionPopupState),
    ) => {
      popup = typeof next === "function" ? next(popup) : next
      popupRef.current = popup
    }
    const ext = buildCommunityMentionExtension({
      membersRef: { current: [] as Member[] },
      contextRef,
      popupRef,
      setPopup,
      onSearchMembersRef: { current: search },
      queryRef,
    })
    return {
      callbacks: getRenderCallbacks(ext),
      contextRef,
      popup: () => popup,
      popupRef,
      search,
      setPopup,
    }
  }

  const items = rankMentionItems(
    [member("m1", "Ada", "0001"), member("m2", "Adel", "0002")],
    "channel",
    "ad",
  )

  it("inserts the existing user's ID while preserving the membership picker ID", () => {
    const harness = setup(), raw = vi.fn()
    const ranked = rankMentionItems([{
      ...member("membership", "Ada", "0001"), userId: "user-ada",
    }], "channel", "ad")
    expect(ranked[0].id).toBe("membership")
    harness.callbacks.onStart({ items: ranked, query: "ad", command: raw })
    harness.popup().command!({ id: "membership", label: "Ada#0001" })
    expect(raw).toHaveBeenCalledExactlyOnceWith({ id: "user-ada", label: "Ada#0001" })
  })

  it("rejects unfocused publication and late updates; a retired command cannot insert", () => {
    const harness = setup(), raw = vi.fn()
    editor.isFocused = false
    harness.callbacks.onStart({ items, query: "ad", command: raw })
    expect(harness.popup().command).toBeNull()
    editor.isFocused = true
    harness.callbacks.onStart({ items, query: "ad", command: raw })
    const stale = harness.popup().command!
    harness.callbacks.onExit()
    harness.callbacks.onUpdate({ items, query: "ad", command: raw })
    expect(harness.popup().command).toBeNull()
    harness.callbacks.onStart({ items, query: "ad", command: raw })
    stale({ id: "m1", label: "Ada#0001" })
    expect(raw).not.toHaveBeenCalled()
    harness.popup().command!({ id: "m1", label: "Ada#0001" })
    expect(raw).toHaveBeenCalledExactlyOnceWith({ id: "m1", label: "Ada#0001" })
  })

  it("old editor exit cannot clear a replacement editor popup or its search", () => {
    const harness = setup()
    harness.callbacks.onStart({ items, query: "ad", command: vi.fn() })
    const current = harness.popup()
    editorRef.current = { isFocused: true, isDestroyed: false } as Editor
    harness.callbacks.onExit()
    expect(harness.popup()).toBe(current)
    expect(harness.search).not.toHaveBeenCalled()
  })

  it("starts and updates popup state with a stable getRect identity while preserving only an in-range selection", () => {
    const harness = setup()
    const firstCommand = vi.fn()
    const rectA = { top: 10, bottom: 26, left: 20, right: 24 } as DOMRect
    const rectB = { top: 30, bottom: 46, left: 40, right: 44 } as DOMRect
    const firstRect = vi.fn(() => rectA)
    harness.callbacks.onStart({
      items,
      query: "ad",
      command: firstCommand,
      clientRect: firstRect,
    })
    const initialGetRect = harness.popup().getRect
    expect(harness.popup()).toEqual({
      items,
      query: "ad",
      selectedIndex: 0,
      command: expect.any(Function),
      getRect: expect.any(Function),
    })
    expect(initialGetRect?.()).toBe(rectA)

    harness.setPopup({ ...harness.popup(), selectedIndex: 1 })
    const nextCommand = vi.fn()
    const nextRect = vi.fn(() => rectB)
    harness.callbacks.onUpdate({
      items,
      query: "ade",
      command: nextCommand,
      clientRect: nextRect,
    })
    expect(harness.popup()).toEqual({
      items,
      query: "ade",
      selectedIndex: 1,
      command: expect.any(Function),
      getRect: initialGetRect,
    })
    expect(harness.popup().getRect?.()).toBe(rectB)

    harness.callbacks.onUpdate({
      items: items.slice(0, 1),
      query: "ada",
      command: nextCommand,
      clientRect: null,
    })
    expect(harness.popup()).toMatchObject({
      items: items.slice(0, 1),
      query: "ada",
      selectedIndex: 0,
      getRect: null,
    })
  })

  it("uses props.query directly on onStart/onUpdate instead of a stale queryRef and keeps queryRef synced", () => {
    const queryRef = { current: "stale-previous" }
    const harness = setup(queryRef)
    const command = vi.fn()
    harness.callbacks.onStart({
      items,
      query: "al",
      command,
      clientRect: null,
    })
    expect(harness.popup().query).toBe("al")
    expect(queryRef.current).toBe("al")

    queryRef.current = "stale-mid-session"
    harness.callbacks.onUpdate({
      items,
      query: "ali",
      command,
      clientRect: null,
    })
    expect(harness.popup().query).toBe("ali")
    expect(queryRef.current).toBe("ali")
  })

  it("returns matching local members immediately even when remote search is configured", () => {
    const membersRef = {
      current: [member("m1", "Alice", "0001"), member("m2", "Bob", "0002")] as Member[],
    }
    const search = vi.fn()
    const ext = buildCommunityMentionExtension({
      membersRef,
      contextRef: { current: "channel" as MentionContext },
      popupRef: { current: EMPTY_MENTION_STATE as MentionPopupState },
      setPopup: () => {},
      onSearchMembersRef: { current: search },
    })
    const result = getItemsCallback(ext)({ query: "al" }) as Array<{ id: string }>
    expect(search).toHaveBeenCalledWith("al")
    expect(result.map((item) => item.id)).toEqual(["m1"])
  })

  it("selects with Enter and Tab, then clears search and popup state", () => {
    const harness = setup()
    const command = vi.fn()
    harness.setPopup({
      items,
      query: "ad",
      selectedIndex: 1,
      command,
      getRect: null,
    })
    const enter = keyboardEvent("Enter")
    expect(harness.callbacks.onKeyDown({ event: enter })).toBe(true)
    expect(enter.preventDefault).toHaveBeenCalledOnce()
    expect(command).toHaveBeenLastCalledWith({ id: items[1].id, label: items[1].label })
    expect(harness.search).toHaveBeenLastCalledWith("")
    expect(harness.popup()).toEqual(EMPTY_MENTION_STATE)

    harness.setPopup({
      items,
      query: "ad",
      selectedIndex: 0,
      command,
      getRect: null,
    })
    const tab = keyboardEvent("Tab")
    expect(harness.callbacks.onKeyDown({ event: tab })).toBe(true)
    expect(tab.preventDefault).toHaveBeenCalledOnce()
    expect(command).toHaveBeenLastCalledWith({ id: items[0].id, label: items[0].label })
    expect(harness.popup()).toEqual(EMPTY_MENTION_STATE)
  })

  it("dismisses on Escape and exit, and wraps arrow navigation", () => {
    const harness = setup()
    harness.setPopup({
      items,
      query: "ad",
      selectedIndex: items.length - 1,
      command: vi.fn(),
      getRect: null,
    })
    const down = keyboardEvent("ArrowDown")
    expect(harness.callbacks.onKeyDown({ event: down })).toBe(true)
    expect(down.preventDefault).toHaveBeenCalledOnce()
    expect(harness.popup().selectedIndex).toBe(0)

    const up = keyboardEvent("ArrowUp")
    expect(harness.callbacks.onKeyDown({ event: up })).toBe(true)
    expect(up.preventDefault).toHaveBeenCalledOnce()
    expect(harness.popup().selectedIndex).toBe(items.length - 1)

    const escape = keyboardEvent("Escape")
    expect(harness.callbacks.onKeyDown({ event: escape })).toBe(true)
    expect(escape.preventDefault).toHaveBeenCalledOnce()
    expect(escape.stopPropagation).toHaveBeenCalledOnce()
    expect(harness.search).toHaveBeenLastCalledWith("")
    expect(harness.popup()).toEqual(EMPTY_MENTION_STATE)

    harness.setPopup({
      items: [],
      query: "missing",
      selectedIndex: 0,
      command: vi.fn(),
      getRect: null,
    })
    const emptyEnter = keyboardEvent("Enter")
    expect(harness.callbacks.onKeyDown({ event: emptyEnter })).toBe(false)
    expect(emptyEnter.preventDefault).not.toHaveBeenCalled()
    expect(harness.search).toHaveBeenLastCalledWith("")
    expect(harness.popup()).toEqual(EMPTY_MENTION_STATE)

    harness.setPopup({
      items: [],
      query: "missing",
      selectedIndex: 0,
      command: vi.fn(),
      getRect: null,
    })
    const emptyEscape = keyboardEvent("Escape")
    expect(harness.callbacks.onKeyDown({ event: emptyEscape })).toBe(true)
    expect(emptyEscape.preventDefault).toHaveBeenCalledOnce()
    expect(emptyEscape.stopPropagation).toHaveBeenCalledOnce()
    expect(harness.popup()).toEqual(EMPTY_MENTION_STATE)

    harness.setPopup({
      items,
      query: "ad",
      selectedIndex: 0,
      command: vi.fn(),
      getRect: null,
    })
    harness.callbacks.onExit()
    expect(harness.search).toHaveBeenLastCalledWith("")
    expect(harness.popup()).toEqual(EMPTY_MENTION_STATE)
  })

  it("does not consume composing, empty, or unrelated key events", () => {
    const harness = setup()
    harness.setPopup({
      items,
      query: "ad",
      selectedIndex: 0,
      command: vi.fn(),
      getRect: null,
    })
    expect(harness.callbacks.onKeyDown({ event: keyboardEvent("Enter", true) })).toBe(false)
    expect(harness.callbacks.onKeyDown({ event: keyboardEvent("Space") })).toBe(false)
    harness.setPopup(EMPTY_MENTION_STATE)
    expect(harness.callbacks.onKeyDown({ event: keyboardEvent("Enter") })).toBe(false)
  })

  it("ignores stale publication and insertion in DM but still cleans up on exit", () => {
    const harness = setup()
    const staleCommand = vi.fn()
    harness.setPopup({
      items,
      query: "ad",
      selectedIndex: 0,
      command: staleCommand,
      getRect: null,
    })
    const beforeTransition = harness.popup()
    harness.contextRef.current = "dm"

    harness.callbacks.onStart({ items, query: "new", command: vi.fn() })
    harness.callbacks.onUpdate({ items: items.slice(0, 1), query: "updated", command: vi.fn() })
    expect(harness.popup()).toBe(beforeTransition)

    for (const key of ["Enter", "Tab", "ArrowDown", "ArrowUp", "Escape"]) {
      const event = keyboardEvent(key)
      expect(harness.callbacks.onKeyDown({ event })).toBe(false)
      expect(event.preventDefault).not.toHaveBeenCalled()
    }
    expect(staleCommand).not.toHaveBeenCalled()

    harness.callbacks.onExit()
    expect(harness.search).toHaveBeenLastCalledWith("")
    expect(harness.popup()).toEqual(EMPTY_MENTION_STATE)
  })
})

describe("detectMentionType", () => {
  it.each([
    "𠮷@everyone", "𠀀@everyone", "𝟙@everyone", "@everyone𠮷", "@everyone𠀀", "@everyone𝟙",
    "\\@everyone", "&#64;everyone", "`@everyone`", "```\n@everyone\n```",
    "[@everyone](https://example.com)", "[label](https://example.com/@everyone)",
  ])("does not classify protected/literal input as a broadcast: %s", (text) => {
    expect(detectMentionType(text)).toBeUndefined()
    expect(detectMentionType(`${text}\n\n@everyone`)).toBe("everyone")
  })

  it("finds @everyone as a standalone token", () => {
    expect(detectMentionType("hi @everyone")).toBe("everyone")
  })

  it("does NOT detect @here — it was removed as a broadcast trigger", () => {
    // @here is no longer a mention type.
    expect(detectMentionType("ping @here please")).toBe(undefined)
  })

  it("still detects @everyone when @here also appears (here is inert now)", () => {
    expect(detectMentionType("yo @here and @everyone")).toBe("everyone")
    expect(detectMentionType("yo @everyone and @here")).toBe("everyone")
  })

  it("ignores @everyone inside a longer identifier", () => {
    expect(detectMentionType("email me at user@everyone.com")).toBe(undefined)
    expect(detectMentionType("@everyoneone hey")).toBe(undefined)
  })

  it("returns undefined for plain text", () => {
    expect(detectMentionType("just a regular message")).toBe(undefined)
    expect(detectMentionType("")).toBe(undefined)
  })

  it("matches @everyone at start of string", () => {
    expect(detectMentionType("@everyone hello")).toBe("everyone")
  })

  it("matches @everyone at end of string", () => {
    expect(detectMentionType("hello @everyone")).toBe("everyone")
  })

  it("respects punctuation as a boundary", () => {
    expect(detectMentionType("(@everyone)")).toBe("everyone")
    expect(detectMentionType("@everyone,")).toBe("everyone")
  })

  it("does not treat a Unicode letter immediately after the token as a boundary — the #4 charset fix", () => {
    // Before the fix, `ID` was ASCII-only (`[A-Za-z0-9_]`), so `ä` in
    // `@everyoneäx` was wrongly treated as a non-identifier boundary character,
    // making `@everyoneäx` look like a genuine standalone `@everyone` token.
    expect(detectMentionType("cc @everyoneäx")).toBe(undefined)
  })
})

describe("orderMembersByRecentSpeakers — memoized stability", () => {
  it("reuses the previous array reference when incoming messages keep the same recent-speaker priority order", () => {
    const members = [member("u1", "Alice", "0001"), member("u2", "Bob", "0002"), member("u3", "Cara", "0003")]
    const first = orderMembersByRecentSpeakers(members, [{ authorId: "u2", type: "chat" }])
    expect(first.map((m) => m.id)).toEqual(["u2", "u1", "u3"])

    const second = orderMembersByRecentSpeakers(members, [
      { authorId: "u2", type: "chat" },
      { authorId: "u2", type: "chat" },
    ])
    expect(second).toBe(first)

    const third = orderMembersByRecentSpeakers(members, [
      { authorId: "u2", type: "chat" },
      { authorId: "u3", type: "chat" },
    ])
    expect(third).not.toBe(first)
    expect(third.map((m) => m.id)).toEqual(["u3", "u2", "u1"])
  })
})
