import { createElement, useEffect } from "react"
import { act, render as rtlRender } from "@/test/react-dom-harness"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  buildMention: vi.fn(),
  buildChannel: vi.fn(),
  rankMention: vi.fn(),
  rankChannel: vi.fn(),
}))

vi.mock("@/lib/community/messages/mention-extension", () => ({
  EMPTY_MENTION_STATE: {
    items: [],
    query: "",
    selectedIndex: 0,
    command: null,
    getRect: null,
  },
  buildCommunityMentionExtension: (...args: unknown[]) =>
    mocks.buildMention(...args),
  rankMentionItems: (...args: unknown[]) => mocks.rankMention(...args),
}))

vi.mock("@/lib/community/messages/channel-ref-extension", () => ({
  EMPTY_CHANNEL_REF_STATE: {
    items: [],
    selectedIndex: 0,
    command: null,
    getRect: null,
  },
  buildCommunityChannelRefExtension: (...args: unknown[]) =>
    mocks.buildChannel(...args),
  rankChannelRefItems: (...args: unknown[]) => mocks.rankChannel(...args),
}))

vi.mock("@tiptap/suggestion", () => ({ exitSuggestion: vi.fn() }))

import { useComposerSuggestions } from "./use-composer-suggestions"
import { exitSuggestion } from "@tiptap/suggestion"
import type { ChannelRefCandidate } from "@/lib/community/messages/channel-ref-extension"
import type { Member } from "@/lib/community/models/people"

type Options = Omit<Parameters<typeof useComposerSuggestions>[0], "editorRef" | "canSuggest" | "scope">
type Result = ReturnType<typeof useComposerSuggestions>
const editor = {
  isFocused: true,
  isDestroyed: false,
  on: vi.fn(),
  off: vi.fn(),
  view: { dom: document.createElement("div"), state: {}, hasFocus: () => editor.isFocused, composing: false },
} as unknown as import("@tiptap/react").Editor
const editorRef = { current: editor }
const canSuggest = (candidate: import("@tiptap/react").Editor) => candidate === editor && candidate.isFocused

function Harness({
  resultRef,
  presentationHistory,
  ...options
}: Options & {
  resultRef: { current: Result | null }
  presentationHistory?: Array<Result["channelRefPresentation"]>
}) {
  const result = useComposerSuggestions({ ...options, editorRef, canSuggest, scope: options.context })
  presentationHistory?.push(result.channelRefPresentation)
  useEffect(() => {
    resultRef.current = result
  }, [result, resultRef])
  return createElement("suggestions-probe")
}

const member = (overrides: Partial<Member> = {}): Member =>
  ({
    id: "member-1",
    userId: "user-1",
    name: "Ada",
    discriminator: "0001",
    avatar: "A",
    status: "online",
    ...overrides,
  }) as Member

const channel = (
  overrides: Partial<ChannelRefCandidate> = {},
): ChannelRefCandidate => ({
  id: "channel-1",
  name: "general",
  serverId: "server-1",
  serverName: "One",
  serverDiscriminator: "0001",
  ...overrides,
})

const candidateSource = (
  search: (query: string) => void,
  overrides: Partial<NonNullable<Options["mentionCandidates"]>> = {},
) => ({
  loading: false,
  loadingMore: false,
  hasMore: false,
  failed: false,
  searchQuery: "",
  searchStatus: "idle" as const,
  loadMore: vi.fn(),
  search,
  ...overrides,
})

const ADA_MENTION_ITEM = {
  kind: "member" as const,
  id: "member-1",
  userId: "user-1",
  label: "Ada#0001",
  name: "Ada",
  discriminator: "0001",
  avatar: "A",
  status: "online" as const,
}

const channelRefSource = (
  overrides: Partial<NonNullable<Options["channelRefCandidateSource"]>> = {},
) => ({
  loading: false,
  failed: false,
  ...overrides,
})

async function mountSuggestions(
  initial: Partial<Options> & {
    presentationHistory?: Array<Result["channelRefPresentation"]>
  } = {},
) {
  const resultRef: { current: Result | null } = { current: null }
  const makeProps = (overrides: typeof initial = {}) => ({
    members: [],
    context: "channel" as const,
    channelRefCandidates: [],
    ...initial,
    ...overrides,
    resultRef,
  })
  let renderer!: ReturnType<typeof rtlRender>
  await act(async () => {
    renderer = rtlRender(createElement(Harness, makeProps()))
  })
  const mentionOptions = mocks.buildMention.mock.calls[0][0]
  const channelOptions = mocks.buildChannel.mock.calls[0][0]
  const rerender = async (overrides: typeof initial) => {
    await act(async () => {
      renderer.rerender(createElement(Harness, makeProps(overrides)))
    })
  }
  const setMentionPopup = async (overrides: Record<string, unknown> = {}) => {
    await act(async () => {
      mentionOptions.setPopup({
        items: [],
        query: "",
        selectedIndex: 0,
        command: vi.fn(),
        getRect: null,
        ...overrides,
      })
    })
  }
  const setChannelPopup = async (overrides: Record<string, unknown> = {}) => {
    await act(async () => {
      channelOptions.setPopup({
        items: [],
        selectedIndex: 0,
        command: vi.fn(),
        getRect: null,
        ...overrides,
      })
    })
  }
  return {
    resultRef,
    renderer,
    mentionOptions,
    channelOptions,
    rerender,
    setMentionPopup,
    setChannelPopup,
    runMentionQuery: (query: string) =>
      (resultRef.current!.mentionExtension as unknown as { runQuery: (q: string) => unknown }).runQuery(query),
    runChannelQuery: (query: string) =>
      (resultRef.current!.channelRefExtension as unknown as { runQuery: (q: string) => unknown }).runQuery(query),
  }
}

describe("useComposerSuggestions", () => {
  beforeEach(() => {
    editor.isFocused = true
    vi.mocked(exitSuggestion).mockClear()
    mocks.buildMention.mockReset()
    mocks.buildChannel.mockReset()
    mocks.rankMention.mockReset()
    mocks.rankChannel.mockReset()
    mocks.buildMention.mockImplementation((options) => ({
      name: "mention-extension",
      options: { suggestion: { pluginKey: { getState: vi.fn(() => ({ active: true })) } } },
      allow: () => options.contextRef.current !== "dm",
      runQuery: (query: string) => {
        if (options.contextRef.current === "dm") return []
        options.queryRef.current = query
        options.onSearchMembersRef.current?.(query)
        return mocks.rankMention(
          options.membersRef.current,
          options.contextRef.current,
          query,
        )
      },
    }))
    mocks.buildChannel.mockImplementation((options) => ({
      name: "channel-extension",
      options: { suggestion: { pluginKey: { getState: vi.fn(() => ({ active: true })) } } },
      runQuery: (query: string) => {
        options.queryRef.current = query
        options.onIntentRef.current?.()
        return mocks.rankChannel(options.candidatesRef.current, query)
      },
    }))
    mocks.rankMention.mockReturnValue([])
    mocks.rankChannel.mockReturnValue([])
  })

  it("clears refs synchronously, exits actual keys, and rejects old editor reset", async () => {
    const { resultRef, mentionOptions, setMentionPopup } = await mountSuggestions()
    await setMentionPopup({ query: "a" })
    vi.mocked(exitSuggestion).mockClear()
    const current = resultRef.current!
    act(() => {
      current.resetPopups(editor)
      expect(current.mentionPopupRef.current.command).toBeNull()
      expect(current.channelRefPopupRef.current.command).toBeNull()
    })
    expect(vi.mocked(exitSuggestion).mock.calls).toEqual([
      [editor.view, current.mentionExtension.options.suggestion.pluginKey],
      [editor.view, current.channelRefExtension.options.suggestion.pluginKey],
    ])
    vi.mocked(exitSuggestion).mockClear()
    act(() => {
      mentionOptions.setPopup({ items: [], query: "a", selectedIndex: 0, command: vi.fn(), getRect: null })
      current.resetPopups({} as typeof editor)
      expect(current.mentionPopupRef.current.command).toBeTypeOf("function")
      current.resetPopups(editor, false)
      expect(current.mentionPopupRef.current.command).toBeNull()
    })
    expect(exitSuggestion).not.toHaveBeenCalled()

    // Inactive suggestion plugin keys must not dispatch no-op exitSuggestion transactions.
    const mentionKey = current.mentionExtension.options.suggestion.pluginKey as unknown as {
      getState: ReturnType<typeof vi.fn>
    }
    const channelKey = current.channelRefExtension.options.suggestion.pluginKey as unknown as {
      getState: ReturnType<typeof vi.fn>
    }
    mentionKey.getState.mockReturnValue({ active: false })
    channelKey.getState.mockReturnValue({ active: false })
    act(() => {
      current.resetPopups(editor)
    })
    expect(exitSuggestion).not.toHaveBeenCalled()
  })

  it("builds only the two custom extensions once and refreshes live refs", async () => {
    const firstSearch = vi.fn()
    const {
      resultRef,
      mentionOptions,
      channelOptions,
      rerender,
      setMentionPopup,
      setChannelPopup,
      runMentionQuery,
      runChannelQuery,
    } = await mountSuggestions({
      members: [member()],
      mentionCandidates: candidateSource(firstSearch, { searchQuery: "ad", searchStatus: "ready" }),
      channelRefCandidates: [channel()],
      onChannelRefIntent: vi.fn(),
    })
    const firstMentionExtension = resultRef.current!.mentionExtension
    const firstChannelExtension = resultRef.current!.channelRefExtension

    const nextMembers = [member({ avatar: "B", status: "offline" })]
    const nextChannels = [channel({ serverName: "Two" })]
    const nextSearch = vi.fn()
    const nextIntent = vi.fn()
    const nextSource = candidateSource(nextSearch, { searchQuery: "ad", searchStatus: "ready" })
    await rerender({
      members: nextMembers,
      context: "thread",
      mentionCandidates: nextSource,
      channelRefCandidates: nextChannels,
      onChannelRefIntent: nextIntent,
    })

    expect(mocks.buildMention).toHaveBeenCalledOnce()
    expect(mocks.buildChannel).toHaveBeenCalledOnce()
    expect(resultRef.current!.mentionExtension).toBe(firstMentionExtension)
    expect(resultRef.current!.channelRefExtension).toBe(firstChannelExtension)
    expect(mentionOptions.membersRef.current).toBe(nextMembers)
    expect(mentionOptions.contextRef.current).toBe("thread")
    expect(mentionOptions.onSearchMembersRef.current).toBe(nextSearch)
    expect(channelOptions.candidatesRef.current).toBe(nextChannels)
    expect(channelOptions.onIntentRef.current).toBe(nextIntent)

    await setMentionPopup()
    await setChannelPopup({ query: "gen" })

    mocks.rankMention.mockReturnValue([{ id: "latest-member" }])
    expect(runMentionQuery("ad")).toEqual([{ id: "latest-member" }])
    expect(nextSearch).toHaveBeenCalledWith("ad")
    expect(mocks.rankMention).toHaveBeenLastCalledWith(nextMembers, "thread", "ad")

    mocks.rankChannel.mockReturnValue([{ id: "latest-channel" }])
    expect(runChannelQuery("gen")).toEqual([{ id: "latest-channel" }])
    expect(nextIntent).toHaveBeenCalledOnce()
    expect(mocks.rankChannel).toHaveBeenLastCalledWith(nextChannels, "gen")

    const thirdMembers = [member({ name: "Ada Latest" })]
    const thirdChannels = [channel({ name: "general-latest" })]
    await rerender({
      members: thirdMembers,
      context: "thread",
      mentionCandidates: nextSource,
      channelRefCandidates: thirdChannels,
      onChannelRefIntent: nextIntent,
    })
    expect(mocks.rankMention).toHaveBeenLastCalledWith(thirdMembers, "thread", "ad")
    expect(mocks.rankChannel).toHaveBeenLastCalledWith(thirdChannels, "gen")
  })

  it("ends both old suggestions across a live DM transition without rebuilding extensions", async () => {
    const search = vi.fn()
    const channelItem = channel()
    const { resultRef, rerender, setMentionPopup, setChannelPopup } = await mountSuggestions({
      members: [member()],
      mentionCandidates: candidateSource(search),
      channelRefCandidates: [channelItem],
    })
    const extension = resultRef.current!.mentionExtension as unknown as {
      allow: () => boolean
      runQuery: (query: string) => unknown
    }
    await setMentionPopup({ items: [ADA_MENTION_ITEM], query: "ad" })
    await setChannelPopup({ items: [channelItem] })
    expect(extension.allow()).toBe(true)

    extension.runQuery("ad")
    search.mockClear()
    mocks.rankMention.mockClear()
    mocks.rankChannel.mockReturnValue([channelItem])
    await rerender({ members: [], context: "dm", mentionCandidates: candidateSource(search) })

    expect(mocks.buildMention).toHaveBeenCalledOnce()
    expect(resultRef.current!.mentionExtension).toBe(extension)
    expect(extension.allow()).toBe(false)
    expect(resultRef.current!.mentionPopup).toEqual({
      items: [],
      query: "",
      selectedIndex: 0,
      command: null,
      getRect: null,
    })
    expect(resultRef.current!.channelRefPopup).toEqual({
      items: [],
      selectedIndex: 0,
      command: null,
      getRect: null,
    })
    expect(search).toHaveBeenCalledOnce()
    expect(search).toHaveBeenLastCalledWith("")
    search.mockClear()
    expect(extension.runQuery("abc")).toEqual([])
    expect(search).not.toHaveBeenCalled()
    expect(mocks.rankMention).not.toHaveBeenCalled()

    mocks.rankMention.mockReturnValue([ADA_MENTION_ITEM])
    await rerender({ members: [member()], context: "thread", mentionCandidates: candidateSource(search) })
    expect(resultRef.current!.mentionExtension).toBe(extension)
    expect(extension.allow()).toBe(true)
    expect(extension.runQuery("ad")).toEqual([ADA_MENTION_ITEM])
    expect(search).toHaveBeenCalledWith("ad")
    expect(mocks.rankMention).toHaveBeenLastCalledWith([member()], "thread", "ad")
  })

  it("reranks open mentions, preserves valid selection, and detects visual changes", async () => {
    const secondItem = { ...ADA_MENTION_ITEM, id: "member-2", userId: "user-2" }
    const { resultRef, rerender, setMentionPopup } = await mountSuggestions({ members: [member()] })
    await setMentionPopup({ items: [ADA_MENTION_ITEM, secondItem], selectedIndex: 1 })

    const unchangedState = resultRef.current!.mentionPopup
    mocks.rankMention.mockReturnValue([ADA_MENTION_ITEM, secondItem])
    await rerender({ members: [member({ name: "Ada Lovelace" })] })
    expect(resultRef.current!.mentionPopup).toBe(unchangedState)

    mocks.rankMention.mockReturnValue([{ ...ADA_MENTION_ITEM, status: "offline" }, secondItem])
    await rerender({ members: [member({ status: "offline" })] })
    expect(resultRef.current!.mentionPopup.items[0]).toMatchObject({ status: "offline" })
    expect(resultRef.current!.mentionPopup.selectedIndex).toBe(1)

    mocks.rankMention.mockReturnValue([{ ...ADA_MENTION_ITEM, avatar: "C" }])
    await rerender({ members: [member({ avatar: "C" })], context: "thread" })
    expect(resultRef.current!.mentionPopup.selectedIndex).toBe(0)
  })

  it("leaves bare-@ continuation to the popup edge and exposes first search pages while loading more", async () => {
    const search = vi.fn()
    const loadMore = vi.fn()
    const { resultRef, rerender, setMentionPopup } = await mountSuggestions({
      members: [member()],
      mentionCandidates: candidateSource(search, { hasMore: true, loadMore }),
    })
    await setMentionPopup({ items: [{ kind: "everyone", id: "everyone", label: "everyone" }] })
    expect(loadMore).not.toHaveBeenCalled()
    expect(resultRef.current!.mentionPresentation.status).toBe("ready")
    expect(resultRef.current!.mentionPagination).toMatchObject({ hasMore: true, loadMore })

    await setMentionPopup({ query: "ad" })
    expect(resultRef.current!.mentionPresentation.status).toBe("loading")

    mocks.rankMention.mockReturnValue([ADA_MENTION_ITEM])
    await rerender({
      mentionCandidates: candidateSource(search, {
        searchQuery: "ad",
        searchStatus: "loading-more",
        loadMore,
      }),
    })
    expect(resultRef.current!.mentionPopup.items).toEqual([ADA_MENTION_ITEM])
    expect(resultRef.current!.mentionPresentation.status).toBe("loading-more")

    await setMentionPopup({ query: "bob" })
    expect(resultRef.current!.mentionPresentation.status).toBe("loading")
  })

  it("maps matching search loading, loading-more, ready, and empty states to presentation", async () => {
    const search = vi.fn()
    const { resultRef, rerender, setMentionPopup, runMentionQuery } = await mountSuggestions({
      members: [member()],
      mentionCandidates: candidateSource(search, { searchQuery: "ad", searchStatus: "loading" }),
    })
    const renderWith = async (
      searchStatus: NonNullable<Options["mentionCandidates"]>["searchStatus"],
      items: Array<typeof ADA_MENTION_ITEM>,
    ) => {
      mocks.rankMention.mockReturnValue(items)
      await rerender({ mentionCandidates: candidateSource(search, { searchQuery: "ad", searchStatus }) })
    }

    expect(runMentionQuery("ad")).toEqual([])
    expect(search).toHaveBeenCalledWith("ad")
    expect(mocks.rankMention).toHaveBeenLastCalledWith([member()], "channel", "ad")
    await setMentionPopup({ query: "ad" })
    expect(resultRef.current!.mentionPresentation.status).toBe("loading")

    await renderWith("idle", [])
    expect(resultRef.current!.mentionPresentation.status).toBe("loading")

    await renderWith("loading-more", [ADA_MENTION_ITEM])
    expect(resultRef.current!.mentionPopup.items).toEqual([ADA_MENTION_ITEM])
    expect(resultRef.current!.mentionPresentation.status).toBe("loading-more")
    expect(mocks.rankMention).toHaveBeenLastCalledWith([member()], "channel", "ad")

    await renderWith("ready", [ADA_MENTION_ITEM])
    expect(resultRef.current!.mentionPresentation.status).toBe("ready")

    await renderWith("ready", [])
    expect(resultRef.current!.mentionPopup.items).toEqual([])
    expect(resultRef.current!.mentionPresentation.status).toBe("empty")

    await renderWith("empty", [])
    expect(mocks.rankMention).toHaveBeenLastCalledWith([member()], "channel", "ad")
    expect(resultRef.current!.mentionPopup.items).toEqual([])
    expect(resultRef.current!.mentionPresentation.status).toBe("empty")
  })

  it("uses common read state for local private search and retains matching cache on remote errors", async () => {
    mocks.rankMention.mockImplementation((rows: Member[]) => (rows.length ? [ADA_MENTION_ITEM] : []))
    const local = (loading: boolean, failed: boolean) => ({ loading, failed })
    const { resultRef, rerender, setMentionPopup, runMentionQuery } = await mountSuggestions({
      members: [member()],
      mentionCandidates: local(true, false),
    })
    const show = (source: Options["mentionCandidates"], members = [member()]) =>
      rerender({ members, mentionCandidates: source })

    await setMentionPopup({ items: runMentionQuery("ad"), query: "ad" })
    expect(resultRef.current!.mentionPresentation.status).toBe("loading")
    expect(resultRef.current!.mentionPopup.items).toEqual([ADA_MENTION_ITEM])
    await show(local(false, true))
    expect(resultRef.current!.mentionPresentation.status).toBe("error")
    expect(resultRef.current!.mentionPopup.items).toEqual([ADA_MENTION_ITEM])
    await show(local(false, false))
    expect(resultRef.current!.mentionPresentation.status).toBe("ready")
    await show(local(false, false), [])
    expect(resultRef.current!.mentionPresentation.status).toBe("empty")
    await show(candidateSource(vi.fn(), { searchQuery: "ad", searchStatus: "error", failed: true }))
    expect(resultRef.current!.mentionPresentation.status).toBe("error")
    expect(resultRef.current!.mentionPopup.items).toEqual([ADA_MENTION_ITEM])
    await show(candidateSource(vi.fn(), { searchQuery: "older", searchStatus: "ready", hasMore: true }))
    expect(resultRef.current!.mentionPresentation.status).toBe("loading-more")
    expect(resultRef.current!.mentionPopup.items).toEqual([ADA_MENTION_ITEM])
    await show(candidateSource(vi.fn(), { searchQuery: "older", searchStatus: "ready", hasMore: true }), [])
    expect(resultRef.current!.mentionPresentation.status).toBe("loading")
    expect(resultRef.current!.mentionPopup.items).toEqual([])
    await show(local(false, false))
    await act(async () => resultRef.current!.resetPopups())
    expect(resultRef.current!.mentionPopup.items).toEqual([])
  })

  it("keeps channel state when only serverName changes and resets both popups", async () => {
    const { resultRef, rerender, setMentionPopup, setChannelPopup } = await mountSuggestions({
      context: "dm",
      channelRefCandidates: [channel()],
    })
    await setMentionPopup({ items: [{ kind: "everyone", id: "everyone", label: "everyone" }] })
    await setChannelPopup({ items: [channel()] })
    const previousState = resultRef.current!.channelRefPopup
    const renamedServer = channel({ serverName: "Two" })
    mocks.rankChannel.mockReturnValue([renamedServer])
    await rerender({ channelRefCandidates: [renamedServer] })
    expect(resultRef.current!.channelRefPopup).not.toBe(previousState)
    expect(resultRef.current!.channelRefPopup.items[0].serverName).toBe("Two")

    const withDiscrim = channel({ serverName: "Two", serverDiscriminator: "0002" })
    mocks.rankChannel.mockReturnValue([withDiscrim])
    await rerender({ channelRefCandidates: [withDiscrim] })
    expect(resultRef.current!.channelRefPopup.items[0].serverDiscriminator).toBe("0002")

    const second = channel({ id: "channel-2", name: "random" })
    mocks.rankChannel.mockReturnValue([channel(), second])
    await setChannelPopup({ items: [channel(), second], selectedIndex: 1 })
    const updatedFirst = channel({ name: "general-updated" })
    mocks.rankChannel.mockReturnValue([updatedFirst, second])
    await rerender({ channelRefCandidates: [updatedFirst, second] })
    expect(resultRef.current!.channelRefPopup.selectedIndex).toBe(1)

    const finalChannel = channel({ name: "final" })
    mocks.rankChannel.mockReturnValue([finalChannel])
    await rerender({ channelRefCandidates: [finalChannel] })
    expect(resultRef.current!.channelRefPopup.selectedIndex).toBe(0)

    await act(async () => resultRef.current!.resetPopups())
    expect(resultRef.current!.mentionPopup.command).toBeNull()
    expect(resultRef.current!.channelRefPopup.command).toBeNull()
  })

  it("maps the optional DM channel source without opening a closed popup", async () => {
    const { resultRef, rerender, setChannelPopup } = await mountSuggestions({
      context: "dm",
      channelRefCandidateSource: channelRefSource({ loading: true }),
    })
    await setChannelPopup()
    expect(resultRef.current!.channelRefPresentation).toEqual({ status: "loading" })

    await rerender({ channelRefCandidateSource: channelRefSource({ failed: true }) })
    expect(resultRef.current!.channelRefPresentation).toEqual({ status: "error" })

    await rerender({ channelRefCandidateSource: channelRefSource() })
    expect(resultRef.current!.channelRefPresentation).toEqual({ status: "empty" })

    const ready = channel()
    mocks.rankChannel.mockReturnValue([ready])
    await rerender({ channelRefCandidates: [ready], channelRefCandidateSource: channelRefSource() })
    expect(resultRef.current!.channelRefPopup.items).toEqual([ready])
    expect(resultRef.current!.channelRefPresentation).toEqual({ status: "ready" })

    // Non-empty directory with 0 matching items (e.g. typing a Unix path like /Users/...) hides empty status
    mocks.rankChannel.mockReturnValue([])
    await setChannelPopup()
    expect(resultRef.current!.channelRefPresentation).toBeUndefined()

    await act(async () => resultRef.current!.resetPopups())
    const late = channel({ name: "late" })
    mocks.rankChannel.mockReturnValue([late])
    await rerender({ channelRefCandidates: [late], channelRefCandidateSource: channelRefSource() })
    expect(resultRef.current!.channelRefPopup.command).toBeNull()
    expect(resultRef.current!.channelRefPopup.items).toEqual([])

    await rerender({ context: "channel", channelRefCandidates: [], channelRefCandidateSource: undefined })
    expect(resultRef.current!.channelRefPresentation).toBeUndefined()
  })

  it("reconciles a stale suggestion snapshot against warm candidates without loading", async () => {
    const ready = channel()
    mocks.rankChannel.mockReturnValue([ready])
    const { resultRef, channelOptions, setChannelPopup } = await mountSuggestions({
      context: "dm",
      channelRefCandidates: [ready],
      channelRefCandidateSource: channelRefSource(),
    })
    await setChannelPopup({ query: "" })
    expect(resultRef.current!.channelRefPresentation).toEqual({ status: "ready" })
    expect(resultRef.current!.channelRefPopup.items).toEqual([ready])
    expect(channelOptions.popupRef.current.items).toEqual([ready])
  })

  it("ranks resolved candidates before presenting the live popup", async () => {
    const presentationHistory: Array<Result["channelRefPresentation"]> = []
    const { resultRef, rerender, setChannelPopup } = await mountSuggestions({
      context: "dm",
      channelRefCandidateSource: channelRefSource({ loading: true }),
      presentationHistory,
    })
    await setChannelPopup()

    const ready = channel()
    mocks.rankChannel.mockReturnValue([ready])
    presentationHistory.length = 0
    await rerender({ channelRefCandidates: [ready], channelRefCandidateSource: channelRefSource() })

    expect(presentationHistory.length).toBeGreaterThan(0)
    expect(presentationHistory.every((presentation) => presentation?.status === "ready")).toBe(true)
    expect(resultRef.current!.channelRefPopup.items).toEqual([ready])
  })
})
