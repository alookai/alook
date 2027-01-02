import { beforeEach, describe, it, expect, vi } from "vitest"
import { orderChannelRefCandidatesByRecency } from "./composer-candidate-helpers"
import {
  buildCommunityChannelRefExtension as buildChannelRef,
  rankChannelRefItems,
  toChannelRefCandidate,
  toChannelRefCommandProps,
  EMPTY_CHANNEL_REF_STATE,
  type ChannelRefCandidate,
  type ChannelRefPopupState,
} from "./channel-ref-extension"

import type { Editor } from "@tiptap/react"

const editor = { isFocused: true, isDestroyed: false } as Editor
const editorRef: { current: Editor | null } = { current: editor }
const canSuggest = (candidate: Editor) => candidate === editorRef.current && candidate.isFocused && !candidate.isDestroyed
const buildCommunityChannelRefExtension = (options: Omit<Parameters<typeof buildChannelRef>[0], "editorRef" | "canSuggest">) =>
  buildChannelRef({ ...options, editorRef, canSuggest })
beforeEach(() => { editorRef.current = editor; editor.isFocused = true })

const candidate = (
  id: string,
  name: string,
  serverId = "s1",
  serverName = "Studio",
  serverDiscriminator = "0042",
): ChannelRefCandidate => ({
  id,
  name,
  serverId,
  serverName,
  serverDiscriminator,
})

describe("rankChannelRefItems", () => {
  const candidates = [
    candidate("c1", "general"),
    candidate("c2", "gear-talk"),
    candidate("c3", "random"),
  ]

  it("ranks prefix matches before substring matches, case-insensitively", () => {
    const items = rankChannelRefItems(candidates, "GE")
    expect(items.map((i) => i.id)).toEqual(["c1", "c2"])
  })

  it("returns everything (prefix bucket) for an empty query", () => {
    const items = rankChannelRefItems(candidates, "")
    expect(items.map((i) => i.id)).toEqual(["c1", "c2", "c3"])
  })

  it("caps the list at the same limit convention as rankMentionItems (8)", () => {
    const many = Array.from({ length: 20 }, (_, i) => candidate(`c${i}`, `chan${i}`))
    expect(rankChannelRefItems(many, "").length).toBe(8)
  })

  it("puts substring-only matches after prefix matches", () => {
    const items = rankChannelRefItems(
      [candidate("c1", "abc-general"), candidate("c2", "general")],
      "general",
    )
    expect(items.map((i) => i.id)).toEqual(["c2", "c1"])
  })

  it("matches by server name, /server/channel path, and fuzzy subsequence across servers", () => {
    const crossServer = [
      candidate("c1", "gus-board", "s1", "Alook", "5620"),
      candidate("c2", "gus-issues", "s1", "Alook", "5620"),
      candidate("c3", "general", "s2", "Merryshipmas", "4175"),
      candidate("c4", "alook-notes", "s2", "Merryshipmas", "4175"),
    ]
    // Typing server name matches both channels named with it (prefix first) and all channels in that server
    expect(rankChannelRefItems(crossServer, "alook").map((i) => i.id)).toEqual(["c4", "c1", "c2"])
    // Typing server/ lists all channels in matching server
    expect(rankChannelRefItems(crossServer, "alook/").map((i) => i.id)).toEqual(["c1", "c2"])
    // Typing server/channel narrows within that server by prefix/substring (including server#disc/channel)
    expect(rankChannelRefItems(crossServer, "alook/iss").map((i) => i.id)).toEqual(["c2"])
    expect(rankChannelRefItems(crossServer, "alook#5620/board").map((i) => i.id)).toEqual(["c1"])
    // Multi-segment Unix/API paths (2nd slash or sparse subsequence) never match or hijack Enter
    const pathTraps = [
      ...crossServer,
      candidate("c5", "annual-plan", "s3", "DevOps", "1111"),
    ]
    expect(rankChannelRefItems(pathTraps, "dev/null")).toEqual([])
    expect(rankChannelRefItems(pathTraps, "Users/alice/src/web/app.tsx")).toEqual([])
    // Fuzzy subsequence across server/channel without slash
    expect(rankChannelRefItems(crossServer, "agb").map((i) => i.id)).toEqual(["c1"])
    expect(rankChannelRefItems(crossServer, "mgen").map((i) => i.id)).toEqual(["c3"])
  })

  it("exits suggestion via allow() once a query contains a second slash (Unix/API paths)", () => {
    const ext = buildChannelRef({
      editorRef: { current: editor as never },
      canSuggest: () => true,
      candidatesRef: { current: [] },
      popupRef: { current: EMPTY_CHANNEL_REF_STATE },
      setPopup: vi.fn(),
    })
    const opts =
      (ext as unknown as { config: { addOptions?: () => { suggestion?: { allow?: (p: unknown) => boolean } } } }).config.addOptions?.()
      ?? (ext as unknown as { options?: { suggestion?: { allow?: (p: unknown) => boolean } } }).options
    const allow = opts?.suggestion?.allow
    expect(allow).toBeTypeOf("function")
    const fakeState = (text: string) => ({ doc: { textBetween: () => text } })
    expect(allow!({ editor, state: fakeState("/alook"), range: { from: 0, to: 6 } })).toBe(true)
    expect(allow!({ editor, state: fakeState("/alook/gus"), range: { from: 0, to: 10 } })).toBe(true)
    expect(allow!({ editor, state: fakeState("/Users/alice/src"), range: { from: 0, to: 16 } })).toBe(false)
  })
})

// Reach into the extension the same way the composer does — read
// `configuration.suggestion.items` off the configured node, mirroring
// `mention-extension.test.ts`'s introspection style (no jsdom/browser).
function getItemsCallback(
  ext: ReturnType<typeof buildCommunityChannelRefExtension>,
): (props: { query: string }) => unknown[] {
  const config = (ext as unknown as { config: { addOptions?: () => { suggestion?: { items?: unknown; allowToIncludeChar?: boolean } } } }).config
  const opts = config.addOptions?.() ?? (ext as unknown as { options?: { suggestion?: { items?: unknown; allowToIncludeChar?: boolean } } }).options
  const suggestion = opts?.suggestion
  expect(suggestion?.allowToIncludeChar).toBe(true)
  const items = suggestion?.items as ((props: unknown) => ChannelRefCandidate[]) | undefined
  if (!items) throw new Error("suggestion.items not found")
  return (props) => items({ ...props, editor })
}

type RenderNodeProps = {
  options?: { HTMLAttributes?: Record<string, unknown> }
  node: {
    attrs: {
      label?: string | null
      id?: string | null
      serverId?: string | null
      serverName?: string | null
      serverDiscriminator?: string | null
    }
  }
}

function getRenderFns(ext: ReturnType<typeof buildCommunityChannelRefExtension>): {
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

function getKeyDownCallback(
  ext: ReturnType<typeof buildCommunityChannelRefExtension>,
): (props: { event: KeyboardEvent }) => boolean {
  const config = (ext as unknown as { config: { addOptions?: () => { suggestion?: { render?: unknown } } } }).config
  const opts = config.addOptions?.() ?? (ext as unknown as { options?: { suggestion?: { render?: unknown } } }).options
  const render = (opts?.suggestion as { render?: () => { onKeyDown?: unknown } } | undefined)?.render
  if (!render) throw new Error("suggestion.render not found")
  const handlers = render()
  const onKeyDown = handlers.onKeyDown as ((props: { event: KeyboardEvent }) => boolean) | undefined
  if (!onKeyDown) throw new Error("onKeyDown not found")
  return (props) => onKeyDown({ ...props, view: editor.view } as never)
}

function getExitCallback(
  ext: ReturnType<typeof buildCommunityChannelRefExtension>,
): () => void {
  const config = (ext as unknown as { config: { addOptions?: () => { suggestion?: { render?: unknown } } } }).config
  const opts = config.addOptions?.() ?? (ext as unknown as { options?: { suggestion?: { render?: unknown } } }).options
  const render = (opts?.suggestion as { render?: () => { onExit?: unknown } } | undefined)?.render
  if (!render) throw new Error("suggestion.render not found")
  const onExit = render().onExit as ((props: unknown) => void) | undefined
  if (!onExit) throw new Error("suggestion.onExit not found")
  return () => onExit({ editor })
}

function getPopupLifecycleCallbacks(
  ext: ReturnType<typeof buildCommunityChannelRefExtension>,
): {
  onStart: (props: {
    items: ChannelRefCandidate[]
    query?: string
    command: () => void
    clientRect?: () => DOMRect | null
  }) => void
  onUpdate: (props: {
    items: ChannelRefCandidate[]
    query?: string
    command: () => void
    clientRect?: () => DOMRect | null
  }) => void
} {
  const config = (ext as unknown as {
    config: { addOptions?: () => { suggestion?: { render?: unknown } } }
  }).config
  const opts = config.addOptions?.()
    ?? (ext as unknown as { options?: { suggestion?: { render?: unknown } } }).options
  const render = (opts?.suggestion as {
    render?: () => { onStart?: unknown; onUpdate?: unknown }
  } | undefined)?.render
  if (!render) throw new Error("suggestion.render not found")
  const { onStart, onUpdate } = render()
  if (!onStart || !onUpdate) throw new Error("suggestion popup lifecycle not found")
  const callbacks = { onStart, onUpdate } as ReturnType<typeof getPopupLifecycleCallbacks>
  return {
    onStart: (props) => callbacks.onStart({ ...props, editor } as never),
    onUpdate: (props) => callbacks.onUpdate({ ...props, editor } as never),
  }
}

function build(
  candidates: ChannelRefCandidate[] = [],
  popup: ChannelRefPopupState = EMPTY_CHANNEL_REF_STATE,
  onIntent?: () => void,
) {
  const candidatesRef = { current: candidates }
  const popupRef = { current: popup }
  const onIntentRef = { current: onIntent }
  const setPopup = vi.fn((next: ChannelRefPopupState | ((current: ChannelRefPopupState) => ChannelRefPopupState)) => {
    popupRef.current = typeof next === "function" ? next(popupRef.current) : next
  })
  const queryRef = { current: "" }
  const ext = buildCommunityChannelRefExtension({ candidatesRef, popupRef, onIntentRef, setPopup, queryRef })
  return { ext, candidatesRef, popupRef, onIntentRef, setPopup, queryRef }
}

describe("toChannelRefCommandProps", () => {
  it("builds the same complete candidate for server-scoped and directory call sites", () => {
    expect(toChannelRefCandidate(
      { id: "srv_1", name: "Alook", discriminator: "5620" },
      { id: "chn_1", name: "general" },
    )).toEqual({
      id: "chn_1",
      name: "general",
      serverId: "srv_1",
      serverName: "Alook",
      serverDiscriminator: "5620",
    })
  })

  it("maps the complete canonical server identity through both insertion paths", () => {
    const item = candidate("chn_1", "general", "srv_1", "Studio")
    expect(toChannelRefCommandProps(item)).toEqual({
      id: "chn_1",
      label: "general",
      serverId: "srv_1",
      serverName: "Studio",
      serverDiscriminator: "0042",
    })
  })
})

describe("buildCommunityChannelRefExtension — suggestion.items callback", () => {
  it("reads live candidates via candidatesRef.current", () => {
    const { ext, candidatesRef } = build([candidate("c1", "general")])
    const items = getItemsCallback(ext)
    expect(items({ query: "" })).toEqual([candidate("c1", "general")])

    // Live ref — mutate after the extension is built; items() must see it.
    candidatesRef.current = [candidate("c1", "general"), candidate("c2", "random")]
    expect((items({ query: "" }) as ChannelRefCandidate[]).map((i) => i.id)).toEqual(["c1", "c2"])
  })

  it("updates the shared queryRef.current on each items() call", () => {
    const { ext, queryRef } = build([candidate("c1", "general")])
    const items = getItemsCallback(ext)
    items({ query: "gen" })
    expect(queryRef.current).toBe("gen")
    items({ query: "general" })
    expect(queryRef.current).toBe("general")
  })

  it("signals directory demand when slash suggestions are evaluated", () => {
    const onIntent = vi.fn()
    const { ext } = build([], EMPTY_CHANNEL_REF_STATE, onIntent)
    getItemsCallback(ext)({ query: "" })
    expect(onIntent).toHaveBeenCalledTimes(1)
  })

  it("emits one directory intent per suggestion session and resets on exit", () => {
    const onIntent = vi.fn()
    const { ext } = build([], EMPTY_CHANNEL_REF_STATE, onIntent)
    const items = getItemsCallback(ext)
    const onExit = getExitCallback(ext)

    items({ query: "" })
    items({ query: "g" })
    items({ query: "gen" })
    expect(onIntent).toHaveBeenCalledTimes(1)

    onExit()
    items({ query: "" })
    items({ query: "r" })
    expect(onIntent).toHaveBeenCalledTimes(2)
  })
})

describe("buildCommunityChannelRefExtension — popup lifecycle", () => {
  it("rejects unfocused intent/publication and late updates; an old command stays inert", () => {
    const items = [candidate("c1", "general")], raw = vi.fn(), intent = vi.fn()
    const { ext, popupRef } = build(items, EMPTY_CHANNEL_REF_STATE, intent)
    const callbacks = getPopupLifecycleCallbacks(ext)
    editor.isFocused = false
    expect(getItemsCallback(ext)({ query: "gen" })).toEqual([])
    callbacks.onStart({ items, query: "gen", command: raw })
    expect(intent).not.toHaveBeenCalled()
    expect(popupRef.current.command).toBeNull()
    editor.isFocused = true
    callbacks.onStart({ items, query: "gen", command: raw })
    const stale = popupRef.current.command!
    getExitCallback(ext)()
    callbacks.onUpdate({ items, query: "gen", command: raw })
    expect(popupRef.current.command).toBeNull()
    callbacks.onStart({ items, query: "gen", command: raw })
    stale(toChannelRefCommandProps(items[0]))
    expect(raw).not.toHaveBeenCalled()
    popupRef.current.command!(toChannelRefCommandProps(items[0]))
    expect(raw).toHaveBeenCalledExactlyOnceWith(toChannelRefCommandProps(items[0]))
  })

  it("old editor exit cannot clear a replacement editor popup", () => {
    const items = [candidate("c1", "general")], { ext, popupRef } = build(items)
    getPopupLifecycleCallbacks(ext).onStart({ items, command: vi.fn() })
    const current = popupRef.current
    editorRef.current = { isFocused: true, isDestroyed: false } as Editor
    getExitCallback(ext)()
    expect(popupRef.current).toBe(current)
  })
  it("passes the live query through onStart/onUpdate and defaults a missing query", () => {
    const items = [candidate("c1", "general")]
    const command = vi.fn()
    const { ext, setPopup } = build(items)
    const { onStart, onUpdate } = getPopupLifecycleCallbacks(ext)

    onStart({ items, query: "gen", command })
    onStart({ items, command })
    expect(setPopup.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ query: "gen" }))
    expect(setPopup.mock.calls[1]?.[0]).toEqual(expect.objectContaining({ query: "" }))

    setPopup.mockClear()
    onUpdate({ items, query: "gene", command })
    onUpdate({ items, command })
    const current = { ...EMPTY_CHANNEL_REF_STATE, items, selectedIndex: 0 }
    const firstUpdate = setPopup.mock.calls[0]?.[0] as (cur: ChannelRefPopupState) => ChannelRefPopupState
    const secondUpdate = setPopup.mock.calls[1]?.[0] as (cur: ChannelRefPopupState) => ChannelRefPopupState
    expect(firstUpdate(current)).toEqual(expect.objectContaining({ query: "gene" }))
    expect(secondUpdate(current)).toEqual(expect.objectContaining({ query: "" }))
  })
})

describe("buildCommunityChannelRefExtension — renderText/renderHTML", () => {
  it("renderText produces /serverName#discriminator/label", () => {
    const { ext } = build()
    const { renderText } = getRenderFns(ext)
    expect(
      renderText({
        node: { attrs: { id: "chn_abc", serverId: "srv_xyz", serverName: "Studio", serverDiscriminator: "0042", label: "general" } },
      }),
    ).toBe("/Studio#0042/general")
  })

  it("renderText never falls back to raw serverId or channel id when canonical fields are missing", () => {
    const { ext } = build()
    const { renderText } = getRenderFns(ext)
    // serverName missing, label present -> plain non-ref label text, never /srv_xyz/general.
    expect(
      renderText({
        node: { attrs: { id: "chn_abc", serverId: "srv_xyz", serverName: null, label: "general" } },
      }),
    ).toBe("general")
    // serverName present, label missing -> empty string, never /Studio#0042/chn_abc.
    expect(
      renderText({
        node: { attrs: { id: "chn_abc", serverId: "srv_xyz", serverName: "Studio", serverDiscriminator: "0042", label: null } },
      }),
    ).toBe("")
  })

  it("never emits a bare server display name or raw serverId when the discriminator is missing", () => {
    const { ext } = build()
    const { renderText } = getRenderFns(ext)
    expect(
      renderText({
        node: { attrs: { id: "chn_abc", serverId: "srv_xyz", serverName: "Studio", serverDiscriminator: null, label: "general" } },
      }),
    ).toBe("general")
  })

  it("renderHTML shows a compact /label chip", () => {
    const { ext } = build()
    const { renderHTML } = getRenderFns(ext)
    const spec = renderHTML({ options: { HTMLAttributes: {} }, node: { attrs: { label: "general", id: "chn_abc" } } })
    expect(spec).toEqual(["span", {}, "/general"])
  })

  it("renderHTML never emits raw channel id when label is missing", () => {
    const { ext } = build()
    const { renderHTML } = getRenderFns(ext)
    const spec = renderHTML({ options: { HTMLAttributes: {} }, node: { attrs: { label: null, id: "chn_abc" } } })
    expect(spec).toEqual(["span", {}, ""])
  })

  it("renderText NEVER emits a literal `/null/<id>` when serverId is unset (regression guard)", () => {
    const { ext } = build()
    const { renderText } = getRenderFns(ext)
    expect(
      renderText({ node: { attrs: { id: "chn_abc", serverId: null, label: "general" } } }),
    ).not.toContain("null")
    expect(
      renderText({ node: { attrs: { id: "chn_abc", serverId: null, label: "general" } } }),
    ).toBe("general")
  })

  it("renderText emits empty string instead of raw channel id when server and label are missing", () => {
    const { ext } = build()
    const { renderText } = getRenderFns(ext)
    expect(
      renderText({ node: { attrs: { id: "chn_abc", serverId: null, serverName: null, label: null } } }),
    ).toBe("")
  })

  it("renderText emits empty string when nothing at all is present (server AND channel both fully missing)", () => {
    const { ext } = build()
    const { renderText } = getRenderFns(ext)
    expect(
      renderText({
        node: { attrs: { id: null, serverId: null, serverName: null, label: null } },
      }),
    ).toBe("")
  })
})

describe("buildCommunityChannelRefExtension — keyboard callback", () => {
  it("ArrowDown/ArrowUp wrap the selectedIndex", () => {
    const items = [candidate("c1", "a"), candidate("c2", "b")]
    const { ext, popupRef, setPopup } = build(items, {
      items,
      selectedIndex: 0,
      command: vi.fn(),
      getRect: null,
    })
    const onKeyDown = getKeyDownCallback(ext)

    const down = { key: "ArrowDown", preventDefault: vi.fn(), isComposing: false } as unknown as KeyboardEvent
    expect(onKeyDown({ event: down })).toBe(true)
    expect(setPopup).toHaveBeenCalledWith(expect.objectContaining({ selectedIndex: 1 }))

    popupRef.current = { ...popupRef.current, selectedIndex: 0 }
    const up = { key: "ArrowUp", preventDefault: vi.fn(), isComposing: false } as unknown as KeyboardEvent
    expect(onKeyDown({ event: up })).toBe(true)
    expect(setPopup).toHaveBeenCalledWith(expect.objectContaining({ selectedIndex: 1 }))
  })

  it("Escape closes the popup and calls preventDefault and stopPropagation even when empty", () => {
    const items = [candidate("c1", "a")]
    const { ext, setPopup } = build(items, { items, selectedIndex: 0, command: vi.fn(), getRect: null })
    const onKeyDown = getKeyDownCallback(ext)
    const esc = { key: "Escape", preventDefault: vi.fn(), stopPropagation: vi.fn(), isComposing: false } as unknown as KeyboardEvent
    expect(onKeyDown({ event: esc })).toBe(true)
    expect(esc.preventDefault).toHaveBeenCalledOnce()
    expect(esc.stopPropagation).toHaveBeenCalledOnce()
    expect(setPopup).toHaveBeenCalledWith(EMPTY_CHANNEL_REF_STATE)

    const empty = build([], { items: [], selectedIndex: 0, command: vi.fn(), getRect: null })
    const emptyKeyDown = getKeyDownCallback(empty.ext)
    const emptyEnter = { key: "Enter", preventDefault: vi.fn(), stopPropagation: vi.fn(), isComposing: false } as unknown as KeyboardEvent
    expect(emptyKeyDown({ event: emptyEnter })).toBe(false)
    expect(emptyEnter.preventDefault).not.toHaveBeenCalled()
    expect(empty.setPopup).toHaveBeenCalledWith(EMPTY_CHANNEL_REF_STATE)

    const emptyForEsc = build([], { items: [], selectedIndex: 0, command: vi.fn(), getRect: null })
    const emptyEscKeyDown = getKeyDownCallback(emptyForEsc.ext)
    const emptyEsc = { key: "Escape", preventDefault: vi.fn(), stopPropagation: vi.fn(), isComposing: false } as unknown as KeyboardEvent
    expect(emptyEscKeyDown({ event: emptyEsc })).toBe(true)
    expect(emptyEsc.preventDefault).toHaveBeenCalledOnce()
    expect(emptyEsc.stopPropagation).toHaveBeenCalledOnce()
    expect(emptyForEsc.setPopup).toHaveBeenCalledWith(EMPTY_CHANNEL_REF_STATE)
  })

  it("IME composition bails (returns false) even with the popup open", () => {
    const items = [candidate("c1", "a")]
    const { ext } = build(items, { items, selectedIndex: 0, command: vi.fn(), getRect: null })
    const onKeyDown = getKeyDownCallback(ext)
    const enter = { key: "Enter", preventDefault: vi.fn(), isComposing: true } as unknown as KeyboardEvent
    expect(onKeyDown({ event: enter })).toBe(false)
  })

  it("selecting a candidate via Enter preserves the discriminator via toChannelRefCommandProps", () => {
    const command = vi.fn()
    const items = [candidate("chn_1", "general", "srv_1", "Studio")]
    const { ext, setPopup } = build(items, { items, selectedIndex: 0, command, getRect: null })
    const onKeyDown = getKeyDownCallback(ext)
    const enter = { key: "Enter", preventDefault: vi.fn(), isComposing: false } as unknown as KeyboardEvent
    expect(onKeyDown({ event: enter })).toBe(true)
    // Regression guard for the name→label mapping bug: passing the raw
    // candidate through as-is would leave `attrs.label` `null` and silently
    // render "/null" in the in-editor chip.
    expect(command).toHaveBeenCalledWith({ id: "chn_1", label: "general", serverId: "srv_1", serverName: "Studio", serverDiscriminator: "0042" })
    expect(command).not.toHaveBeenCalledWith(items[0])
    expect(setPopup).toHaveBeenCalledWith(EMPTY_CHANNEL_REF_STATE)
  })

  it("Tab also selects the highlighted candidate", () => {
    const command = vi.fn()
    const items = [candidate("chn_1", "general", "srv_1", "Studio")]
    const { ext } = build(items, { items, selectedIndex: 0, command, getRect: null })
    const onKeyDown = getKeyDownCallback(ext)
    const tab = { key: "Tab", preventDefault: vi.fn(), isComposing: false } as unknown as KeyboardEvent
    expect(onKeyDown({ event: tab })).toBe(true)
    expect(command).toHaveBeenCalledWith({ id: "chn_1", label: "general", serverId: "srv_1", serverName: "Studio", serverDiscriminator: "0042" })
  })

  it("returns false when there are no items (popup effectively closed)", () => {
    const { ext } = build([], { ...EMPTY_CHANNEL_REF_STATE })
    const onKeyDown = getKeyDownCallback(ext)
    const enter = { key: "Enter", preventDefault: vi.fn(), isComposing: false } as unknown as KeyboardEvent
    expect(onKeyDown({ event: enter })).toBe(false)
  })
})

describe("orderChannelRefCandidatesByRecency", () => {
  const directoryCandidates = [
    candidate("s1_c1", "general", "s1", "Alpha", "1001"),
    candidate("s1_c2", "design", "s1", "Alpha", "1001"),
    candidate("s2_c1", "general", "s2", "Beta", "2002"),
    candidate("s2_c2", "ops", "s2", "Beta", "2002"),
    candidate("s2_c3", "releases", "s2", "Beta", "2002"),
    candidate("s3_c1", "general", "s3", "Gamma", "3003"),
    candidate("s3_c2", "qa", "s3", "Gamma", "3003"),
  ]

  it("preserves input identity for empty, single, stale-only, and already-ordered lists", () => {
    const empty: ChannelRefCandidate[] = []
    const single = [directoryCandidates[0]!]
    expect(orderChannelRefCandidatesByRecency(empty, ["s1_c1"], ["s1"])).toBe(empty)
    expect(orderChannelRefCandidatesByRecency(single, ["s1_c1"], ["s1"])).toBe(single)
    expect(orderChannelRefCandidatesByRecency(directoryCandidates, [], [])).toBe(directoryCandidates)
    expect(orderChannelRefCandidatesByRecency(directoryCandidates, ["deleted_ch"], ["deleted_srv"]))
      .toBe(directoryCandidates)
    expect(orderChannelRefCandidatesByRecency(directoryCandidates, ["s1_c1", "s1_c2"], ["s1"]))
      .toBe(directoryCandidates)
  })

  it("orders Tier 1 by MRU channel, Tier 2 by MRU server preserving directory order, and Tier 3 unvisited", () => {
    const ordered = orderChannelRefCandidatesByRecency(
      directoryCandidates,
      ["s3_c2", "s2_c2", "s3_c2", "missing_ch"],
      ["s3", "s2", "s3", "missing_srv"],
    )
    expect(ordered.map((item) => item.id)).toEqual([
      "s3_c2",
      "s2_c2",
      "s3_c1",
      "s2_c1",
      "s2_c3",
      "s1_c1",
      "s1_c2",
    ])
  })

  it("supports server-only recency when visited leaf IDs are absent from directory candidates", () => {
    const ordered = orderChannelRefCandidatesByRecency(
      directoryCandidates,
      ["thread_not_in_dir"],
      ["s2"],
    )
    expect(ordered.map((item) => item.id)).toEqual([
      "s2_c1",
      "s2_c2",
      "s2_c3",
      "s1_c1",
      "s1_c2",
      "s3_c1",
      "s3_c2",
    ])
  })

  it("breaks equal-score rankChannelRefItems query ties in favor of more recently visited channels", () => {
    const ordered = orderChannelRefCandidatesByRecency(
      directoryCandidates,
      ["s3_c1", "s2_c1"],
      ["s3", "s2"],
    )
    expect(rankChannelRefItems(ordered, "gen").map((item) => item.id)).toEqual([
      "s3_c1",
      "s2_c1",
      "s1_c1",
    ])
  })
})
