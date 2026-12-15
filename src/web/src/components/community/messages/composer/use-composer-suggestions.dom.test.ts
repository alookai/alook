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

const channelRefSource = (
  overrides: Partial<NonNullable<Options["channelRefCandidateSource"]>> = {},
) => ({
  loading: false,
  failed: false,
  ...overrides,
})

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

  it("clears refs synchronously, exits actual keys, and rejects old editor reset", () => {
    const resultRef: { current: Result | null } = { current: null }
    rtlRender(createElement(Harness, { members: [], context: "channel", channelRefCandidates: [], resultRef }))
    const mention = mocks.buildMention.mock.calls[0][0]
    act(() => mention.setPopup({ items: [], query: "a", selectedIndex: 0, command: vi.fn(), getRect: null }))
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
      mention.setPopup({ items: [], query: "a", selectedIndex: 0, command: vi.fn(), getRect: null })
      current.resetPopups({} as typeof editor)
      expect(current.mentionPopupRef.current.command).toBeTypeOf("function")
      current.resetPopups(editor, false)
      expect(current.mentionPopupRef.current.command).toBeNull()
    })
    expect(exitSuggestion).not.toHaveBeenCalled()

    // Inactive suggestion plugin keys must not dispatch no-op exitSuggestion transactions.
    const mentionKey = current.mentionExtension.options.suggestion.pluginKey as { getState: ReturnType<typeof vi.fn> }
    const channelKey = current.channelRefExtension.options.suggestion.pluginKey as { getState: ReturnType<typeof vi.fn> }
    mentionKey.getState.mockReturnValue({ active: false })
    channelKey.getState.mockReturnValue({ active: false })
    act(() => {
      current.resetPopups(editor)
    })
    expect(exitSuggestion).not.toHaveBeenCalled()
  })

  it("builds only the two custom extensions once and refreshes live refs", async () => {
    const resultRef: { current: Result | null } = { current: null }
    const firstMembers = [member()]
    const firstChannels = [channel()]
    const firstSearch = vi.fn()
    let renderer!: ReturnType<typeof rtlRender>
    await act(async () => {
      renderer = rtlRender(
        createElement(Harness, {
          members: firstMembers,
          context: "channel",
          mentionCandidates: candidateSource(firstSearch, {
            searchQuery: "ad",
            searchStatus: "ready",
          }),
          channelRefCandidates: firstChannels,
          onChannelRefIntent: vi.fn(),
          resultRef,
        }),
      )
    })
    const firstMentionExtension = resultRef.current!.mentionExtension
    const firstChannelExtension = resultRef.current!.channelRefExtension
    const mentionOptions = mocks.buildMention.mock.calls[0][0]
    const channelOptions = mocks.buildChannel.mock.calls[0][0]

    const nextMembers = [member({ avatar: "B", status: "offline" })]
    const nextChannels = [channel({ serverName: "Two" })]
    const nextSearch = vi.fn()
    const nextIntent = vi.fn()
    await act(async () => {
      renderer.rerender(
        createElement(Harness, {
          members: nextMembers,
          context: "thread",
          mentionCandidates: candidateSource(nextSearch, {
            searchQuery: "ad",
            searchStatus: "ready",
          }),
          channelRefCandidates: nextChannels,
          onChannelRefIntent: nextIntent,
          resultRef,
        }),
      )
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

    await act(async () => {
      mentionOptions.setPopup({
        items: [],
        query: "",
        selectedIndex: 0,
        command: vi.fn(),
        getRect: null,
      })
      channelOptions.setPopup({
        items: [],
        query: "gen",
        selectedIndex: 0,
        command: vi.fn(),
        getRect: null,
      })
    })

    mocks.rankMention.mockReturnValue([{ id: "latest-member" }])
    const mentionResult = (
      resultRef.current!.mentionExtension as unknown as {
        runQuery: (query: string) => unknown
      }
    ).runQuery("ad")
    expect(mentionResult).toEqual([{ id: "latest-member" }])
    expect(nextSearch).toHaveBeenCalledWith("ad")
    expect(mocks.rankMention).toHaveBeenLastCalledWith(
      nextMembers,
      "thread",
      "ad",
    )

    mocks.rankChannel.mockReturnValue([{ id: "latest-channel" }])
    const channelResult = (
      resultRef.current!.channelRefExtension as unknown as {
        runQuery: (query: string) => unknown
      }
    ).runQuery("gen")
    expect(channelResult).toEqual([{ id: "latest-channel" }])
    expect(nextIntent).toHaveBeenCalledOnce()
    expect(mocks.rankChannel).toHaveBeenLastCalledWith(nextChannels, "gen")

    const thirdMembers = [member({ name: "Ada Latest" })]
    const thirdChannels = [channel({ name: "general-latest" })]
    await act(async () => {
      renderer.rerender(
        createElement(Harness, {
          members: thirdMembers,
          context: "thread",
          mentionCandidates: candidateSource(nextSearch, {
            searchQuery: "ad",
            searchStatus: "ready",
          }),
          channelRefCandidates: thirdChannels,
          onChannelRefIntent: nextIntent,
          resultRef,
        }),
      )
    })
    expect(mocks.rankMention).toHaveBeenLastCalledWith(
      thirdMembers,
      "thread",
      "ad",
    )
    expect(mocks.rankChannel).toHaveBeenLastCalledWith(thirdChannels, "gen")
  })

  it("ends both old suggestions across a live DM transition without rebuilding extensions", async () => {
    const resultRef: { current: Result | null } = { current: null }
    const search = vi.fn()
    const mentionItem = {
      kind: "member" as const,
      id: "member-1",
      userId: "user-1",
      label: "Ada#0001",
      name: "Ada",
      discriminator: "0001",
      avatar: "A",
      status: "online" as const,
    }
    const channelItem = channel()
    let renderer!: ReturnType<typeof rtlRender>
    await act(async () => {
      renderer = rtlRender(createElement(Harness, {
        members: [member()],
        context: "channel",
        mentionCandidates: candidateSource(search),
        channelRefCandidates: [channelItem],
        resultRef,
      }))
    })
    const mentionOptions = mocks.buildMention.mock.calls[0][0]
    const channelOptions = mocks.buildChannel.mock.calls[0][0]
    const extension = resultRef.current!.mentionExtension as unknown as {
      allow: () => boolean
      runQuery: (query: string) => unknown
    }
    const channelCommand = vi.fn()
    await act(async () => {
      mentionOptions.setPopup({
        items: [mentionItem],
        query: "ad",
        selectedIndex: 0,
        command: vi.fn(),
        getRect: null,
      })
      channelOptions.setPopup({
        items: [channelItem],
        selectedIndex: 0,
        command: channelCommand,
        getRect: null,
      })
    })
    expect(extension.allow()).toBe(true)

    extension.runQuery("ad")
    search.mockClear()
    mocks.rankMention.mockClear()
    mocks.rankChannel.mockReturnValue([channelItem])
    await act(async () => {
      renderer.rerender(createElement(Harness, {
        members: [],
        context: "dm",
        mentionCandidates: candidateSource(search),
        channelRefCandidates: [channelItem],
        resultRef,
      }))
    })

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

    mocks.rankMention.mockReturnValue([mentionItem])
    await act(async () => {
      renderer.rerender(createElement(Harness, {
        members: [member()],
        context: "thread",
        mentionCandidates: candidateSource(search),
        channelRefCandidates: [channelItem],
        resultRef,
      }))
    })
    expect(resultRef.current!.mentionExtension).toBe(extension)
    expect(extension.allow()).toBe(true)
    expect(extension.runQuery("ad")).toEqual([mentionItem])
    expect(search).toHaveBeenCalledWith("ad")
    expect(mocks.rankMention).toHaveBeenLastCalledWith(
      [member()],
      "thread",
      "ad",
    )
  })

  it("reranks open mentions, preserves valid selection, and detects visual changes", async () => {
    const resultRef: { current: Result | null } = { current: null }
    const initialItem = {
      kind: "member" as const,
      id: "member-1",
      userId: "user-1",
      label: "Ada#0001",
      name: "Ada",
      discriminator: "0001",
      avatar: "A",
      status: "online" as const,
    }
    const secondItem = { ...initialItem, id: "member-2", userId: "user-2" }
    let renderer!: ReturnType<typeof rtlRender>
    await act(async () => {
      renderer = rtlRender(
        createElement(Harness, {
          members: [member()],
          context: "channel",
          channelRefCandidates: [],
          resultRef,
        }),
      )
    })
    const options = mocks.buildMention.mock.calls[0][0]
    await act(async () => {
      options.setPopup({
        items: [initialItem, secondItem],
        query: "",
        selectedIndex: 1,
        command: vi.fn(),
        getRect: null,
      })
    })

    const unchangedState = resultRef.current!.mentionPopup
    mocks.rankMention.mockReturnValue([initialItem, secondItem])
    await act(async () => {
      renderer.rerender(
        createElement(Harness, {
          members: [member({ name: "Ada Lovelace" })],
          context: "channel",
          channelRefCandidates: [],
          resultRef,
        }),
      )
    })
    expect(resultRef.current!.mentionPopup).toBe(unchangedState)

    mocks.rankMention.mockReturnValue([
      { ...initialItem, status: "offline" },
      secondItem,
    ])
    await act(async () => {
      renderer.rerender(
        createElement(Harness, {
          members: [member({ status: "offline" })],
          context: "channel",
          channelRefCandidates: [],
          resultRef,
        }),
      )
    })
    expect(resultRef.current!.mentionPopup.items[0]).toMatchObject({
      status: "offline",
    })
    expect(resultRef.current!.mentionPopup.selectedIndex).toBe(1)

    mocks.rankMention.mockReturnValue([{ ...initialItem, avatar: "C" }])
    await act(async () => {
      renderer.rerender(
        createElement(Harness, {
          members: [member({ avatar: "C" })],
          context: "thread",
          channelRefCandidates: [],
          resultRef,
        }),
      )
    })
    expect(resultRef.current!.mentionPopup.selectedIndex).toBe(0)
  })

  it("leaves bare-@ continuation to the popup edge and exposes first search pages while loading more", async () => {
    const resultRef: { current: Result | null } = { current: null }
    const search = vi.fn()
    const loadMore = vi.fn()
    let source = candidateSource(search, { hasMore: true, loadMore })
    let renderer!: ReturnType<typeof rtlRender>
    await act(async () => {
      renderer = rtlRender(createElement(Harness, {
        members: [member()],
        context: "channel",
        mentionCandidates: source,
        channelRefCandidates: [],
        resultRef,
      }))
    })
    const options = mocks.buildMention.mock.calls[0][0]
    await act(async () => {
      options.setPopup({
        items: [{ kind: "everyone", id: "everyone", label: "everyone" }],
        query: "",
        selectedIndex: 0,
        command: vi.fn(),
        getRect: null,
      })
    })
    expect(loadMore).not.toHaveBeenCalled()
    expect(resultRef.current!.mentionPresentation.status).toBe("ready")
    expect(resultRef.current!.mentionPagination).toMatchObject({ hasMore: true, loadMore })

    const firstSearchItem = {
      kind: "member" as const,
      id: "member-1",
      userId: "user-1",
      label: "Ada#0001",
      name: "Ada",
      discriminator: "0001",
      avatar: "A",
      status: "online" as const,
    }
    await act(async () => {
      options.setPopup({
        items: [],
        query: "ad",
        selectedIndex: 0,
        command: vi.fn(),
        getRect: null,
      })
    })
    expect(resultRef.current!.mentionPresentation.status).toBe("loading")

    mocks.rankMention.mockReturnValue([firstSearchItem])
    source = candidateSource(search, {
      searchQuery: "ad",
      searchStatus: "loading-more",
      loadMore,
    })
    await act(async () => {
      renderer.rerender(createElement(Harness, {
        members: [member()],
        context: "channel",
        mentionCandidates: source,
        channelRefCandidates: [],
        resultRef,
      }))
    })
    expect(resultRef.current!.mentionPopup.items).toEqual([firstSearchItem])
    expect(resultRef.current!.mentionPresentation.status).toBe("loading-more")

    await act(async () => {
      options.setPopup({
        items: [],
        query: "bob",
        selectedIndex: 0,
        command: vi.fn(),
        getRect: null,
      })
    })
    expect(resultRef.current!.mentionPresentation.status).toBe("loading")
  })

  it("maps matching search loading, loading-more, ready, and empty states to presentation", async () => {
    const resultRef: { current: Result | null } = { current: null }
    const search = vi.fn()
    const item = {
      kind: "member" as const,
      id: "member-1",
      userId: "user-1",
      label: "Ada#0001",
      name: "Ada",
      discriminator: "0001",
      avatar: "A",
      status: "online" as const,
    }
    let renderer!: ReturnType<typeof rtlRender>
    const renderWith = async (
      searchStatus: NonNullable<Options["mentionCandidates"]>["searchStatus"],
      items: typeof item[],
    ) => {
      mocks.rankMention.mockReturnValue(items)
      await act(async () => {
        renderer.rerender(createElement(Harness, {
          members: [member()],
          context: "channel",
          mentionCandidates: candidateSource(search, {
            searchQuery: "ad",
            searchStatus,
          }),
          channelRefCandidates: [],
          resultRef,
        }))
      })
    }

    await act(async () => {
      renderer = rtlRender(createElement(Harness, {
        members: [member()],
        context: "channel",
        mentionCandidates: candidateSource(search, {
          searchQuery: "ad",
          searchStatus: "loading",
        }),
        channelRefCandidates: [],
        resultRef,
      }))
    })
    const options = mocks.buildMention.mock.calls[0][0]
    const runQuery = (
      resultRef.current!.mentionExtension as unknown as {
        runQuery: (query: string) => unknown
      }
    ).runQuery
    expect(runQuery("ad")).toEqual([])
    expect(search).toHaveBeenCalledWith("ad")
    expect(mocks.rankMention).toHaveBeenLastCalledWith(
      [member()],
      "channel",
      "ad",
    )
    await act(async () => {
      options.setPopup({
        items: [],
        query: "ad",
        selectedIndex: 0,
        command: vi.fn(),
        getRect: null,
      })
    })
    expect(resultRef.current!.mentionPresentation.status).toBe("loading")

    await renderWith("idle", [])
    expect(resultRef.current!.mentionPresentation.status).toBe("loading")

    await renderWith("loading-more", [item])
    expect(resultRef.current!.mentionPopup.items).toEqual([item])
    expect(resultRef.current!.mentionPresentation.status).toBe("loading-more")
    expect(mocks.rankMention).toHaveBeenLastCalledWith(
      [member()],
      "channel",
      "ad",
    )

    await renderWith("ready", [item])
    expect(resultRef.current!.mentionPresentation.status).toBe("ready")

    await renderWith("ready", [])
    expect(resultRef.current!.mentionPopup.items).toEqual([])
    expect(resultRef.current!.mentionPresentation.status).toBe("empty")

    await renderWith("empty", [])
    expect(mocks.rankMention).toHaveBeenLastCalledWith(
      [member()],
      "channel",
      "ad",
    )
    expect(resultRef.current!.mentionPopup.items).toEqual([])
    expect(resultRef.current!.mentionPresentation.status).toBe("empty")
  })

  it("uses common read state for local private search and retains matching cache on remote errors", async () => {
    const resultRef: { current: Result | null } = { current: null }
    const item = { kind: "member" as const, id: "member-1", userId: "user-1", label: "Ada#0001", name: "Ada", discriminator: "0001", avatar: "A", status: "online" as const }
    mocks.rankMention.mockImplementation((rows: Member[]) => rows.length ? [item] : [])
    const local = (loading: boolean, failed: boolean) => ({ loading, failed })
    let renderer!: ReturnType<typeof rtlRender>
    const show = async (source: Options["mentionCandidates"], members = [member()]) => {
      await act(async () => renderer.rerender(createElement(Harness, { members, context: "channel", mentionCandidates: source, channelRefCandidates: [], resultRef })))
    }
    await act(async () => { renderer = rtlRender(createElement(Harness, { members: [member()], context: "channel", mentionCandidates: local(true, false), channelRefCandidates: [], resultRef })) })
    const options = mocks.buildMention.mock.calls[0][0]
    const query = (resultRef.current!.mentionExtension as unknown as { runQuery: (query: string) => unknown }).runQuery
    await act(async () => { options.setPopup({ items: query("ad"), query: "ad", selectedIndex: 0, command: vi.fn(), getRect: null }) })
    expect(resultRef.current!.mentionPresentation.status).toBe("loading")
    expect(resultRef.current!.mentionPopup.items).toEqual([item])
    await show(local(false, true))
    expect(resultRef.current!.mentionPresentation.status).toBe("error")
    expect(resultRef.current!.mentionPopup.items).toEqual([item])
    await show(local(false, false))
    expect(resultRef.current!.mentionPresentation.status).toBe("ready")
    await show(local(false, false), [])
    expect(resultRef.current!.mentionPresentation.status).toBe("empty")
    await show(candidateSource(vi.fn(), { searchQuery: "ad", searchStatus: "error", failed: true }))
    expect(resultRef.current!.mentionPresentation.status).toBe("error")
    expect(resultRef.current!.mentionPopup.items).toEqual([item])
    await show(candidateSource(vi.fn(), { searchQuery: "older", searchStatus: "ready", hasMore: true }))
    expect(resultRef.current!.mentionPresentation.status).toBe("loading-more")
    expect(resultRef.current!.mentionPopup.items).toEqual([item])
    await show(candidateSource(vi.fn(), { searchQuery: "older", searchStatus: "ready", hasMore: true }), [])
    expect(resultRef.current!.mentionPresentation.status).toBe("loading")
    expect(resultRef.current!.mentionPopup.items).toEqual([])
    await show(local(false, false))
    await act(async () => resultRef.current!.resetPopups())
    expect(resultRef.current!.mentionPopup.items).toEqual([])
  })

  it("keeps channel state when only serverName changes and resets both popups", async () => {
    const resultRef: { current: Result | null } = { current: null }
    let renderer!: ReturnType<typeof rtlRender>
    await act(async () => {
      renderer = rtlRender(
        createElement(Harness, {
          members: [],
          context: "dm",
          channelRefCandidates: [channel()],
          resultRef,
        }),
      )
    })
    const mentionOptions = mocks.buildMention.mock.calls[0][0]
    const channelOptions = mocks.buildChannel.mock.calls[0][0]
    await act(async () => {
      mentionOptions.setPopup({
        items: [{ kind: "everyone", id: "everyone", label: "everyone" }],
        query: "",
        selectedIndex: 0,
        command: vi.fn(),
        getRect: null,
      })
      channelOptions.setPopup({
        items: [channel()],
        selectedIndex: 0,
        command: vi.fn(),
        getRect: null,
      })
    })
    const previousState = resultRef.current!.channelRefPopup
    mocks.rankChannel.mockReturnValue([channel({ serverName: "Two" })])
    await act(async () => {
      renderer.rerender(
        createElement(Harness, {
          members: [],
          context: "dm",
          channelRefCandidates: [channel({ serverName: "Two" })],
          resultRef,
        }),
      )
    })
    expect(resultRef.current!.channelRefPopup).not.toBe(previousState)
    expect(resultRef.current!.channelRefPopup.items[0].serverName).toBe("Two")

    mocks.rankChannel.mockReturnValue([channel({
      serverName: "Two",
      serverDiscriminator: "0002",
    })])
    await act(async () => {
      renderer.rerender(
        createElement(Harness, {
          members: [],
          context: "dm",
          channelRefCandidates: [channel({
            serverName: "Two",
            serverDiscriminator: "0002",
          })],
          resultRef,
        }),
      )
    })
    expect(resultRef.current!.channelRefPopup.items[0].serverDiscriminator).toBe("0002")

    const second = channel({ id: "channel-2", name: "random" })
    mocks.rankChannel.mockReturnValue([channel(), second])
    await act(async () => {
      channelOptions.setPopup({
        items: [channel(), second],
        selectedIndex: 1,
        command: vi.fn(),
        getRect: null,
      })
    })
    mocks.rankChannel.mockReturnValue([
      channel({ name: "general-updated" }),
      second,
    ])
    await act(async () => {
      renderer.rerender(
        createElement(Harness, {
          members: [],
          context: "dm",
          channelRefCandidates: [channel({ name: "general-updated" }), second],
          resultRef,
        }),
      )
    })
    expect(resultRef.current!.channelRefPopup.selectedIndex).toBe(1)

    mocks.rankChannel.mockReturnValue([channel({ name: "final" })])
    await act(async () => {
      renderer.rerender(
        createElement(Harness, {
          members: [],
          context: "dm",
          channelRefCandidates: [channel({ name: "final" })],
          resultRef,
        }),
      )
    })
    expect(resultRef.current!.channelRefPopup.selectedIndex).toBe(0)

    await act(async () => resultRef.current!.resetPopups())
    expect(resultRef.current!.mentionPopup.command).toBeNull()
    expect(resultRef.current!.channelRefPopup.command).toBeNull()
  })

  it("maps the optional DM channel source without opening a closed popup", async () => {
    const resultRef: { current: Result | null } = { current: null }
    let renderer!: ReturnType<typeof rtlRender>
    await act(async () => {
      renderer = rtlRender(createElement(Harness, {
        members: [],
        context: "dm",
        channelRefCandidates: [],
        channelRefCandidateSource: channelRefSource({ loading: true }),
        resultRef,
      }))
    })
    const channelOptions = mocks.buildChannel.mock.calls[0][0]
    await act(async () => {
      channelOptions.setPopup({
        items: [],
        selectedIndex: 0,
        command: vi.fn(),
        getRect: null,
      })
    })
    expect(resultRef.current!.channelRefPresentation).toEqual({
      status: "loading",
    })

    await act(async () => {
      renderer.rerender(createElement(Harness, {
        members: [],
        context: "dm",
        channelRefCandidates: [],
        channelRefCandidateSource: channelRefSource({ failed: true }),
        resultRef,
      }))
    })
    expect(resultRef.current!.channelRefPresentation).toEqual({
      status: "error",
    })

    await act(async () => {
      renderer.rerender(createElement(Harness, {
        members: [],
        context: "dm",
        channelRefCandidates: [],
        channelRefCandidateSource: channelRefSource(),
        resultRef,
      }))
    })
    expect(resultRef.current!.channelRefPresentation).toEqual({
      status: "empty",
    })

    const ready = channel()
    mocks.rankChannel.mockReturnValue([ready])
    await act(async () => {
      renderer.rerender(createElement(Harness, {
        members: [],
        context: "dm",
        channelRefCandidates: [ready],
        channelRefCandidateSource: channelRefSource(),
        resultRef,
      }))
    })
    expect(resultRef.current!.channelRefPopup.items).toEqual([ready])
    expect(resultRef.current!.channelRefPresentation).toEqual({
      status: "ready",
    })

    // Non-empty directory with 0 matching items (e.g. typing a Unix path like /Users/...) hides empty status
    mocks.rankChannel.mockReturnValue([])
    await act(async () => {
      channelOptions.setPopup({
        items: [],
        selectedIndex: 0,
        command: vi.fn(),
        getRect: null,
      })
    })
    expect(resultRef.current!.channelRefPresentation).toBeUndefined()

    await act(async () => resultRef.current!.resetPopups())
    mocks.rankChannel.mockReturnValue([channel({ name: "late" })])
    await act(async () => {
      renderer.rerender(createElement(Harness, {
        members: [],
        context: "dm",
        channelRefCandidates: [channel({ name: "late" })],
        channelRefCandidateSource: channelRefSource(),
        resultRef,
      }))
    })
    expect(resultRef.current!.channelRefPopup.command).toBeNull()
    expect(resultRef.current!.channelRefPopup.items).toEqual([])

    await act(async () => {
      renderer.rerender(createElement(Harness, {
        members: [],
        context: "channel",
        channelRefCandidates: [],
        resultRef,
      }))
    })
    expect(resultRef.current!.channelRefPresentation).toBeUndefined()
  })

  it("reconciles a stale suggestion snapshot against warm candidates without loading", async () => {
    const resultRef: { current: Result | null } = { current: null }
    const ready = channel()
    mocks.rankChannel.mockReturnValue([ready])
    await act(async () => {
      rtlRender(createElement(Harness, {
        members: [],
        context: "dm",
        channelRefCandidates: [ready],
        channelRefCandidateSource: channelRefSource(),
        resultRef,
      }))
    })
    const channelOptions = mocks.buildChannel.mock.calls[0][0]
    await act(async () => {
      channelOptions.setPopup({
        items: [],
        query: "",
        selectedIndex: 0,
        command: vi.fn(),
        getRect: null,
      })
    })
    expect(resultRef.current!.channelRefPresentation).toEqual({ status: "ready" })
    expect(resultRef.current!.channelRefPopup.items).toEqual([ready])
    expect(channelOptions.popupRef.current.items).toEqual([ready])
  })

  it("ranks resolved candidates before presenting the live popup", async () => {
    const resultRef: { current: Result | null } = { current: null }
    const presentationHistory: Array<Result["channelRefPresentation"]> = []
    let renderer!: ReturnType<typeof rtlRender>
    await act(async () => {
      renderer = rtlRender(createElement(Harness, {
        members: [],
        context: "dm",
        channelRefCandidates: [],
        channelRefCandidateSource: channelRefSource({ loading: true }),
        presentationHistory,
        resultRef,
      }))
    })
    const channelOptions = mocks.buildChannel.mock.calls[0][0]
    await act(async () => {
      channelOptions.setPopup({
        items: [],
        selectedIndex: 0,
        command: vi.fn(),
        getRect: null,
      })
    })

    const ready = channel()
    mocks.rankChannel.mockReturnValue([ready])
    presentationHistory.length = 0
    await act(async () => {
      renderer.rerender(createElement(Harness, {
        members: [],
        context: "dm",
        channelRefCandidates: [ready],
        channelRefCandidateSource: channelRefSource(),
        presentationHistory,
        resultRef,
      }))
    })

    expect(presentationHistory.length).toBeGreaterThan(0)
    expect(presentationHistory.every((presentation) => presentation?.status === "ready")).toBe(true)
    expect(resultRef.current!.channelRefPopup.items).toEqual([ready])
  })
})
