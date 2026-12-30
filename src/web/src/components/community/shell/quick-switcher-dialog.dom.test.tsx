import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { captureAnalyticsBeaconEvents } from "@/test/analytics-test-helpers"
import { openQuickSwitcher, openQuickSwitcherForNewTab, useQuickSwitcherShortcut } from "@/hooks/community/use-quick-switcher-shortcut"
import { QuickSwitcherDialog, type QuickSwitcherItem } from "./quick-switcher-dialog"
import { QuickSwitcherPalette } from "./quick-switcher-dialog-content"
import { filterQuickSwitcherItems } from "./quick-switcher-model"

const mockRouterPush = vi.fn()
const mockChannelRefDirectory = {
  directory: [] as Array<{ id: string; name: string; discriminator: string; channels: Array<{ id: string; name: string; type: string }> }>,
  isLoading: false,
  isError: false,
  isFetching: false,
  refetch: vi.fn(),
}

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockRouterPush }),
}))

vi.mock("@/hooks/community/use-channel-ref-directory", () => ({
  useChannelRefDirectory: () => mockChannelRefDirectory,
}))

vi.mock("./shell-overlays-bundle", async () => ({
  QuickSwitcherDialogContent: (await import("./quick-switcher-dialog-content")).QuickSwitcherDialogContent,
}))
beforeAll(async () => {
  await import("./shell-overlays-bundle")
})

vi.mock("@/lib/community-db/projections", () => ({
  useCanonicalServersById: () => new Map(),
  useDmProjection: () => [],
  useOptionalCommunityDbRegistry: () => null,
}))

const SAMPLE_ITEMS: QuickSwitcherItem[] = [
  { id: "home:friends", kind: "home", label: "Friends", href: "/c/me", keywords: "home contacts" },
  { id: "home:bots", kind: "home", label: "My Bots", href: "/c/me/bots", keywords: "home agents" },
  { id: "ch:1", kind: "channel", label: "design-chat", subtitle: "Alook", serverId: "s1", serverInitial: "A", href: "/c/channels/s1/ch1" },
  { id: "ch:2", kind: "forum", label: "design-issues", subtitle: "Alook", serverId: "s1", serverInitial: "A", href: "/c/channels/s1/ch2" },
  { id: "th:1", kind: "thread", label: "Spotlight motion spec", subtitle: "Alook", parentChannelName: "design-issues", serverId: "s1", serverInitial: "A", href: "/c/channels/s1/th1" },
  { id: "dm:1", kind: "dm", label: "Alice", discriminator: "0001", href: "/c/me/dm1", keywords: "Alice#0001" },
  { id: "gdm:1", kind: "group_dm", label: "Design Crew", memberCount: 4, href: "/c/me/gdm1" },
  { id: "server:1", kind: "server", label: "Alook", discriminator: "5620", serverId: "s1", serverInitial: "A", href: "/c/channels/s1" },
]

beforeEach(() => {
  mockRouterPush.mockReset()
})

describe("QuickSwitcherPalette", () => {
  it("supports multi-token queries, prefix sigils (/, #, @), threads, and keyword matches", () => {
    const ranked = filterQuickSwitcherItems(SAMPLE_ITEMS, "design")
    expect(ranked.map((item) => item.label)).toEqual(["Design Crew", "design-chat", "design-issues", "Spotlight motion spec"])

    const multiToken = filterQuickSwitcherItems(SAMPLE_ITEMS, "alook chat")
    expect(multiToken.map((item) => item.label)).toEqual(["design-chat"])

    const slashChannel = filterQuickSwitcherItems(SAMPLE_ITEMS, "/design")
    expect(slashChannel[0]?.label).toBe("design-chat")

    const hashChannel = filterQuickSwitcherItems(SAMPLE_ITEMS, "#spotlight")
    expect(hashChannel.map((item) => item.label)).toEqual(["Spotlight motion spec"])

    const atDm = filterQuickSwitcherItems(SAMPLE_ITEMS, "@ali")
    expect(atDm[0]?.label).toBe("Alice")

    const handleDisc = filterQuickSwitcherItems(SAMPLE_ITEMS, "#0001")
    expect(handleDisc[0]?.label).toBe("Alice")

    // True subsequence fuzzy match (non-contiguous characters & word initials)
    const fuzzyChannel = filterQuickSwitcherItems(SAMPLE_ITEMS, "dch")
    expect(fuzzyChannel[0]?.label).toBe("design-chat")

    const fuzzyThread = filterQuickSwitcherItems(SAMPLE_ITEMS, "spms")
    expect(fuzzyThread[0]?.label).toBe("Spotlight motion spec")

    const keyword = filterQuickSwitcherItems(SAMPLE_ITEMS, "agents")
    expect(keyword.map((item) => item.label)).toEqual(["My Bots"])
  })

  it("orders empty query by top-10 MRU visit footprint first, fills remaining rows by recency, and rejects scattered fuzzy noise", () => {
    const items: QuickSwitcherItem[] = [
      { id: "ch:old", kind: "channel", label: "old-room", subtitle: "Alook", href: "/c/channels/s1/old", recentAt: 100 },
      { id: "dm:recent", kind: "dm", label: "Alice", discriminator: "6011", href: "/c/me/dm_alice", visitedRank: 0, recentAt: 500 },
      { id: "ch:design", kind: "channel", label: "ui-review", subtitle: "Alook", href: "/c/channels/s1/ui-review", visitedRank: 2, recentAt: 300 },
      { id: "ch:board", kind: "channel", label: "release-board", subtitle: "Alook", href: "/c/channels/s1/board", visitedRank: 1, recentAt: 400 },
      { id: "th:noise", kind: "thread", label: "feat(daemon): unify agent-fallback-client", subtitle: "Alook", parentChannelName: "bug-tracker", href: "/c/channels/s1/th_noise", recentAt: 900 },
    ]
    const defaults = filterQuickSwitcherItems(items, "")
    expect(defaults.slice(0, 3).map((item) => item.id)).toEqual(["dm:recent", "ch:board", "ch:design"])
    expect(defaults[3]?.id).toBe("th:noise")

    // Scattered mid-word match ("alic" across "agent-fallback-client") must not pollute "alic" search results
    const aliceResults = filterQuickSwitcherItems(items, "alic")
    expect(aliceResults.map((item) => item.id)).toEqual(["dm:recent"])
  })

  it("renders flat self-contained rows with no grouping titles, touch-safe scroll container, and ignores touch pointermove", async () => {
    render(
      <QuickSwitcherPalette
        items={SAMPLE_ITEMS}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    )

    // No grouping section headers (Channels / Threads / Direct Messages / Servers / Home)
    expect(screen.queryByRole("group")).toBeNull()

    // Initial synchronous mount caps at 6 visible rows, then settles to 8 rows on next animation frame
    expect(screen.getAllByRole("option")).toHaveLength(6)
    await waitFor(() => {
      expect(screen.getAllByRole("option")).toHaveLength(SAMPLE_ITEMS.length)
    })

    // Self-contained row metadata & type labels
    const options = screen.getAllByRole("option")
    expect(options.length).toBe(SAMPLE_ITEMS.length)
    expect(screen.getByText("#0001")).toBeInTheDocument()
    expect(screen.getByText("Direct message")).toBeInTheDocument()
    expect(screen.getByText("Group · 4 members")).toBeInTheDocument()
    expect(screen.getByText("Alook › design-issues")).toBeInTheDocument()

    // Scroll container opts out of Drawer horizontal swipe capture so mobile touch scroll works natively
    const listbox = screen.getByRole("listbox", { name: "Quick Switcher results" })
    const scrollRoot = listbox.closest('[data-slot="scroll-area"]')
    const scrollViewport = listbox.closest('[data-slot="scroll-area-viewport"]')
    expect(scrollRoot).toHaveAttribute("data-base-ui-swipe-ignore", "")
    expect(scrollViewport?.className).toContain("touch-pan-y")

    // Touch pointermove must not hijack active option selection while scrolling
    const secondBtn = options[1]!.querySelector("button")!
    fireEvent.pointerMove(secondBtn, { clientX: 120, clientY: 220, pointerType: "touch" })
    expect(options[0]).toHaveAttribute("aria-selected", "true")
    expect(options[1]).toHaveAttribute("aria-selected", "false")
  })

  it("filters live, ignores WebKit IME keyCode 229, ignores stationary pointer, and navigates with ArrowDown + Enter", () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()

    render(
      <QuickSwitcherPalette
        items={SAMPLE_ITEMS}
        onSelect={onSelect}
        onClose={onClose}
      />,
    )

    const input = screen.getByRole("combobox", { name: "Jump to server, channel, or conversation" })
    fireEvent.change(input, { target: { value: "design-c" } })
    expect(screen.getAllByRole("option")).toHaveLength(1)

    fireEvent.change(input, { target: { value: "design" } })
    const options = screen.getAllByRole("option")
    expect(options).toHaveLength(4)
    expect(options[0]).toHaveAttribute("aria-selected", "true")

    // WebKit IME composing Enter (keyCode 229) must not commit selection
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
    expect(onSelect).not.toHaveBeenCalled()

    // Record pointer position on row 0, then move down via keyboard
    const row0Btn = options[0]!.querySelector("button")!
    fireEvent.pointerMove(row0Btn, { clientX: 120, clientY: 160 })
    fireEvent.keyDown(input, { key: "ArrowDown" })
    expect(options[1]).toHaveAttribute("aria-selected", "true")

    // Stationary pointer at identical coordinates must not hijack keyboard selection
    fireEvent.pointerMove(row0Btn, { clientX: 120, clientY: 160 })
    expect(options[1]).toHaveAttribute("aria-selected", "true")

    fireEvent.keyDown(input, { key: "Enter" })
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(SAMPLE_ITEMS[2])
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("shows empty state when no destinations match", () => {
    render(
      <QuickSwitcherPalette
        items={SAMPLE_ITEMS}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    )

    const input = screen.getByRole("combobox", { name: "Jump to server, channel, or conversation" })
    fireEvent.change(input, { target: { value: "zzz-nonexistent" } })
    expect(screen.getByText("No matches")).toBeInTheDocument()
    expect(screen.getByText(/No servers, channels, threads, or handles match/)).toBeInTheDocument()
  })

  it("opens via openQuickSwitcher imperative trigger as well as Cmd/Ctrl+K", () => {
    const onToggle = vi.fn()
    const onOpen = vi.fn()
    function Harness() {
      useQuickSwitcherShortcut(true, onToggle, onOpen)
      return null
    }
    const view = render(<Harness />)
    openQuickSwitcher()
    expect(onOpen).toHaveBeenCalledOnce()
    expect(onToggle).not.toHaveBeenCalled()
    view.unmount()
    openQuickSwitcher()
    expect(onOpen).toHaveBeenCalledOnce()
  })

  it("dims the search-well focus ring when arrow-navigating the list or blurring and restores it on typing", () => {
    render(
      <QuickSwitcherPalette
        items={SAMPLE_ITEMS}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    )

    const input = screen.getByRole("combobox", { name: "Jump to server, channel, or conversation" })
    const well = input.closest('[data-slot="quick-switcher-search-well"]')
    expect(well).toHaveAttribute("data-focused", "true")

    fireEvent.keyDown(input, { key: "ArrowDown" })
    expect(well).not.toHaveAttribute("data-focused")

    fireEvent.change(input, { target: { value: "g" } })
    expect(well).toHaveAttribute("data-focused", "true")

    fireEvent.blur(input)
    expect(well).not.toHaveAttribute("data-focused")

    fireEvent.focus(input)
    expect(well).toHaveAttribute("data-focused", "true")
  })

  it("restores focus to the opener button when QuickSwitcherDialog closes via keyboard Escape", async () => {
    render(
      <div>
        <button type="button" onClick={openQuickSwitcher}>
          Open Spotlight
        </button>
        <QuickSwitcherDialog />
      </div>,
    )

    const trigger = screen.getByRole("button", { name: "Open Spotlight" })
    trigger.focus()
    expect(document.activeElement).toBe(trigger)

    fireEvent.click(trigger)
    const input = await screen.findByRole("combobox", { name: "Jump to server, channel, or conversation" })
    expect(input).toBeVisible()

    act(() => {
      fireEvent.keyDown(input, { key: "Escape" })
    })

    await waitFor(() => {
      expect(screen.queryByRole("combobox", { name: "Jump to server, channel, or conversation" })).toBeNull()
    })
    await waitFor(() => {
      expect(document.activeElement).toBe(trigger)
    })
  })

  it("opens the lazy QuickSwitcherDialog from hoisted Cmd+K and Ctrl+K shortcuts", async () => {
    const view = render(<QuickSwitcherDialog />)
    expect(screen.queryByRole("combobox", { name: "Jump to server, channel, or conversation" })).toBeNull()

    fireEvent.keyDown(window, { key: "k", metaKey: true })
    const metaInput = await screen.findByRole("combobox", { name: "Jump to server, channel, or conversation" })
    expect(metaInput).toBeVisible()

    fireEvent.keyDown(window, { key: "k", metaKey: true })
    await waitFor(() => {
      expect(screen.queryByRole("combobox", { name: "Jump to server, channel, or conversation" })).toBeNull()
    })

    fireEvent.keyDown(window, { key: "k", ctrlKey: true })
    const ctrlInput = await screen.findByRole("combobox", { name: "Jump to server, channel, or conversation" })
    expect(ctrlInput).toBeVisible()
    view.unmount()
  })

  it("dismisses a failed switcher load and recovers on subsequent Cmd+K", async () => {
    let attempt = 0
    const loaderSpy = vi.fn()
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)

    try {
      vi.resetModules()
      vi.doMock("./quick-switcher-dialog-content", async () => {
        attempt += 1
        loaderSpy(attempt)
        if (attempt === 1) {
          return Promise.reject(new Error("ChunkLoadError: Loading quick switcher failed"))
        }
        const { QuickSwitcherDialogContent } = await vi.importActual<typeof import("./quick-switcher-dialog-content")>("./quick-switcher-dialog-content")
        return { QuickSwitcherDialogContent }
      })

      const { QuickSwitcherDialog: FreshQuickSwitcherDialog } = await import("./quick-switcher-dialog")
      const view = render(<><button type="button">Origin</button><FreshQuickSwitcherDialog /></>)
      const origin = view.getByRole("button", { name: "Origin" })
      origin.focus()

      fireEvent.keyDown(window, { key: "k", metaKey: true })
      expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load")
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
      await waitFor(() => expect(origin).toHaveFocus())
      expect(loaderSpy).toHaveBeenCalledTimes(1)
      expect(unhandled).not.toHaveBeenCalled()
      expect(screen.queryByRole("combobox", { name: "Jump to server, channel, or conversation" })).toBeNull()

      fireEvent.keyDown(window, { key: "k", metaKey: true })
      const input = await screen.findByRole("combobox", { name: "Jump to server, channel, or conversation" })
      expect(input).toBeVisible()
      expect(loaderSpy).toHaveBeenCalledTimes(2)
      expect(unhandled).not.toHaveBeenCalled()
      view.unmount()
    } finally {
      process.off("unhandledRejection", unhandled)
      vi.doUnmock("./quick-switcher-dialog-content")
      vi.resetModules()
    }
  })
})

describe("QuickSwitcherDialog integration", () => {
  it("defers loading QuickSwitcherDialogContent when closed and lists Home destinations without Workbench when open", async () => {
    const view = render(<QuickSwitcherDialog open={false} />)
    expect(screen.queryByRole("combobox", { name: "Jump to server, channel, or conversation" })).toBeNull()
    view.unmount()

    const onOpenChange = vi.fn()
    render(<QuickSwitcherDialog open onOpenChange={onOpenChange} />)

    expect(await screen.findByText("Friends")).toBeInTheDocument()
    expect(screen.queryByText("Workbench")).toBeNull()
    expect(await screen.findByText("My Bots")).toBeInTheDocument()

    fireEvent.click(screen.getByText("My Bots").closest("button")!)
    expect(mockRouterPush).toHaveBeenCalledExactlyOnceWith("/c/me/bots")
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false)
  })

  it("scrolls the wrapped last option into view on the next frame when pressing ArrowUp past the initial render window", () => {
    const manyItems: QuickSwitcherItem[] = Array.from({ length: 24 }, (_, idx) => ({
      id: `ch:${String(idx).padStart(2, "0")}`,
      kind: "channel" as const,
      label: `channel-${String(idx).padStart(2, "0")}`,
      subtitle: "Alook",
      serverId: "s1",
      serverInitial: "A",
      href: `/c/channels/s1/ch-${idx}`,
    }))
    const expectedLastId = filterQuickSwitcherItems(manyItems, "channel").at(-1)!.id

    const rafCallbacks: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
    const scrollSpy = vi.fn()
    const origScrollIntoView = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrollSpy

    try {
      const view = render(<QuickSwitcherPalette items={manyItems} onSelect={vi.fn()} onClose={vi.fn()} />)
      const input = screen.getByRole("combobox", { name: "Jump to server, channel, or conversation" })

      // Filter to 24 results so progressive initial render limit (4 rows) leaves the last option unmounted.
      fireEvent.change(input, { target: { value: "channel" } })
      expect(document.getElementById(`quick-switcher-opt-${expectedLastId}`)).toBeNull()

      fireEvent.keyDown(input, { key: "ArrowUp" })

      // Progressive render window expanded to materialize the wrapped last option.
      const lastOption = document.getElementById(`quick-switcher-opt-${expectedLastId}`)
      expect(lastOption).not.toBeNull()

      // Deferred rAF scroll scrolls the newly materialized last option into view.
      act(() => {
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()?.(16)
        }
      })
      expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" })
      view.unmount()
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView
      rafSpy.mockRestore()
      cancelSpy.mockRestore()
    }
  })

  it("renders a solid empty New tab canvas with Alook mark and heading when openInNewTab is true, leaving Cmd+K unchanged", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={queryClient}>
        <QuickSwitcherDialog />
      </QueryClientProvider>,
    )

    act(() => openQuickSwitcherForNewTab())
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "New tab" })).toBeVisible()
    })
    const heading = screen.getByRole("heading", { name: "New tab" })
    expect(heading).toHaveStyle({ fontFamily: "var(--font-brand)" })
    const newTabContent = document.querySelector<HTMLElement>("[data-new-tab='true']")
    expect(newTabContent).not.toBeNull()
    expect(newTabContent!.querySelector("svg")).not.toBeNull()
    expect(document.querySelector('[data-slot="new-tab-surface"]')).not.toBeNull()
    expect(screen.getByRole("combobox", { name: "Jump to server, channel, or conversation" })).toBeInTheDocument()

    // Opening via regular Cmd+K helper switches back to standard modal without New tab canvas
    act(() => openQuickSwitcher())
    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: "New tab" })).toBeNull()
    })
    expect(document.querySelector("[data-new-tab='true']")).toBeNull()
    view.unmount()
  })

  it("shows loading and retryable error states when QuickSwitcher directory sources fail, keeps partial-error alert outside listbox, and disables Retry while refetching", async () => {
    const prevLoading = mockChannelRefDirectory.isLoading
    const prevError = mockChannelRefDirectory.isError
    const prevFetching = mockChannelRefDirectory.isFetching
    const refetch = vi.fn().mockResolvedValue(undefined)
    mockChannelRefDirectory.refetch = refetch
    mockChannelRefDirectory.isLoading = true
    mockChannelRefDirectory.isError = false
    mockChannelRefDirectory.isFetching = true
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    try {
      const view = render(
        <QueryClientProvider client={queryClient}>
          <QuickSwitcherDialog open />
        </QueryClientProvider>,
      )
      const input = await screen.findByRole("combobox", { name: "Jump to server, channel, or conversation" })
      fireEvent.change(input, { target: { value: "zzzz-missing-channel" } })
      expect(screen.getByText("Loading results…")).toBeVisible()
      expect(screen.queryByText("No matches")).toBeNull()

      mockChannelRefDirectory.isLoading = false
      mockChannelRefDirectory.isError = true
      mockChannelRefDirectory.isFetching = false
      view.rerender(
        <QueryClientProvider client={queryClient}>
          <QuickSwitcherDialog open />
        </QueryClientProvider>,
      )
      expect(screen.getByText("Couldn't load all results")).toBeVisible()
      fireEvent.click(screen.getByRole("button", { name: "Retry" }))
      expect(refetch).toHaveBeenCalledWith({ cancelRefetch: false })

      mockChannelRefDirectory.isFetching = true
      view.rerender(
        <QueryClientProvider client={queryClient}>
          <QuickSwitcherDialog open />
        </QueryClientProvider>,
      )
      expect(screen.getByRole("button", { name: "Retrying…" })).toBeDisabled()

      fireEvent.change(input, { target: { value: "" } })
      const partialAlert = document.querySelector('[data-slot="quick-switcher-partial-error"]')
      const listbox = document.getElementById("quick-switcher-listbox")
      expect(partialAlert).not.toBeNull()
      expect(listbox).not.toBeNull()
      expect(listbox!.contains(partialAlert)).toBe(false)
      expect(screen.getByRole("button", { name: "Retrying…" })).toBeDisabled()
      view.unmount()
    } finally {
      mockChannelRefDirectory.isLoading = prevLoading
      mockChannelRefDirectory.isError = prevError
      mockChannelRefDirectory.isFetching = prevFetching
    }
  })

  it("caps initial and settled pre-rendered rows at 6 -> 8 and expands smoothly via ArrowDown/ArrowUp and scroll", () => {
    const manyItems: QuickSwitcherItem[] = Array.from({ length: 16 }, (_, idx) => ({
      id: `ch:${String(idx).padStart(2, "0")}`,
      kind: "channel" as const,
      label: `room-${String(idx).padStart(2, "0")}`,
      subtitle: "Alook",
      serverId: "s1",
      serverInitial: "A",
      href: `/c/channels/s1/room-${idx}`,
    }))
    const rafCallbacks: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
    const onSelect = vi.fn()
    try {
      const view = render(<QuickSwitcherPalette items={manyItems} onSelect={onSelect} onClose={vi.fn()} />)
      const input = screen.getByRole("combobox", { name: "Jump to server, channel, or conversation" })
      expect(screen.getAllByRole("option")).toHaveLength(6)

      // Settled rAF pass hydrates to exactly 8 rows (not 12) inside max-h-[24rem].
      act(() => {
        while (rafCallbacks.length > 0) rafCallbacks.shift()?.(16)
      })
      expect(screen.getAllByRole("option")).toHaveLength(8)

      // Real ArrowDown crosses past item 6 (index 6) and item 8 (index 8), expanding rendered rows automatically.
      for (let step = 0; step < 6; step += 1) fireEvent.keyDown(input, { key: "ArrowDown" })
      expect(input).toHaveAttribute("aria-activedescendant", "quick-switcher-opt-ch:06")
      fireEvent.keyDown(input, { key: "ArrowDown" })
      fireEvent.keyDown(input, { key: "ArrowDown" })
      expect(input).toHaveAttribute("aria-activedescendant", "quick-switcher-opt-ch:08")
      expect(screen.getAllByRole("option").length).toBeGreaterThanOrEqual(9)

      // ArrowUp moves back to index 7, and ArrowDown x2 + Enter selects item 9.
      fireEvent.keyDown(input, { key: "ArrowUp" })
      expect(input).toHaveAttribute("aria-activedescendant", "quick-switcher-opt-ch:07")
      fireEvent.keyDown(input, { key: "ArrowDown" })
      fireEvent.keyDown(input, { key: "ArrowDown" })
      expect(input).toHaveAttribute("aria-activedescendant", "quick-switcher-opt-ch:09")

      // Scrolling near bottom expands the remaining empty-query results cleanly (DEFAULT_EMPTY_LIMIT = 12).
      const listbox = screen.getByRole("listbox", { name: "Quick Switcher results" })
      const viewport = listbox.closest('[data-slot="scroll-area-viewport"]')!
      fireEvent.scroll(viewport)
      expect(screen.getAllByRole("option")).toHaveLength(12)

      fireEvent.keyDown(input, { key: "Enter" })
      expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "ch:09" }))
      view.unmount()
    } finally {
      rafSpy.mockRestore()
      cancelSpy.mockRestore()
    }
  })

  it("uses DialogContent initialFocus instead of raw autoFocus and keeps top-K ranking exact on large lists", () => {
    const largeList: QuickSwitcherItem[] = Array.from({ length: 40 }, (_, i) => ({
      id: `ch:${String(i).padStart(2, "0")}`,
      kind: i % 3 === 0 ? "dm" : "channel",
      label: i === 25 ? "Alpha Release" : `channel-${String(40 - i).padStart(2, "0")}`,
      subtitle: i === 25 ? "Core" : "Workspace",
      parentChannelName: i === 25 ? "Launch" : undefined,
      keywords: i === 25 ? "alpha#1234" : `server#${String(1000 + i)}`,
      href: `/c/channels/s1/c${i}`,
      recentAt: (i + 1) * 1000,
      visitedRank: i < 12 ? 11 - i : undefined,
    }))

    // Empty query returns top 10 footprint items by ascending visitedRank + top 2 unvisited by recency.
    const emptyRes = filterQuickSwitcherItems(largeList, "")
    expect(emptyRes).toHaveLength(12)
    expect(emptyRes.slice(0, 10).map((it) => it.visitedRank)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(emptyRes[10]?.id).toBe("ch:39")
    expect(emptyRes[11]?.id).toBe("ch:38")

    // Numeric handle and fuzzy queries reuse cached lowercased fields and cap at 24 sorted results.
    expect(filterQuickSwitcherItems(largeList, "#1234")[0]?.id).toBe("ch:25")
    expect(filterQuickSwitcherItems(largeList, "al rel")[0]?.id).toBe("ch:25")
    expect(filterQuickSwitcherItems(largeList, "channel")).toHaveLength(24)

    const view = render(<QuickSwitcherPalette items={largeList} onSelect={vi.fn()} onClose={vi.fn()} />)
    const input = screen.getByRole("combobox", { name: "Jump to server, channel, or conversation" })
    expect(input.hasAttribute("autofocus")).toBe(false)
    view.unmount()
  })

  it("repositions the sliding indicator when middle items change with same endpoints and active ID", async () => {
    const makeItems = (secondId: string): QuickSwitcherItem[] => [
      { id: "ch:first", kind: "channel", label: "first", href: "/c/channels/s1/first", visitedRank: 0 },
      { id: secondId, kind: "channel", label: secondId, href: `/c/channels/s1/${secondId}`, visitedRank: 1 },
      { id: "ch:mid-b", kind: "channel", label: "mid-b", href: "/c/channels/s1/mid-b", visitedRank: 2 },
      { id: "ch:last", kind: "channel", label: "last", href: "/c/channels/s1/last", visitedRank: 3 },
    ]
    let activeTop = 84
    const view = render(
      <QuickSwitcherPalette items={makeItems("ch:mid-a")} onSelect={vi.fn()} onClose={vi.fn()} />,
    )
    const input = screen.getByRole("combobox", { name: "Jump to server, channel, or conversation" })
    const listbox = screen.getByRole("listbox", { name: "Quick Switcher results" })
    const indicator = listbox.firstElementChild as HTMLElement
    const activeOption = document.getElementById("quick-switcher-opt-ch:mid-b")!
    Object.defineProperty(activeOption, "offsetTop", { configurable: true, get: () => activeTop })
    Object.defineProperty(activeOption, "offsetHeight", { configurable: true, get: () => 36 })

    fireEvent.keyDown(input, { key: "ArrowDown" })
    fireEvent.keyDown(input, { key: "ArrowDown" })
    expect(input).toHaveAttribute("aria-activedescendant", "quick-switcher-opt-ch:mid-b")
    await waitFor(() => {
      expect(indicator.style.transform).toBe("translate3d(0, 84px, 0)")
    })

    // Replace middle item while length (4), endpoints, and active ID (ch:mid-b) stay unchanged.
    activeTop = 104
    view.rerender(
      <QuickSwitcherPalette items={makeItems("ch:mid-x")} onSelect={vi.fn()} onClose={vi.fn()} />,
    )
    await waitFor(() => {
      expect(indicator.style.transform).toBe("translate3d(0, 104px, 0)")
    })
    view.unmount()
  })

  it("emits quick_switcher.open telemetry with warm/cold target and cancels on early dismiss", async () => {
    const analytics = captureAnalyticsBeaconEvents()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={client}>
        <QuickSwitcherDialog />
      </QueryClientProvider>,
    )
    try {
      act(() => { openQuickSwitcher() })
      await waitFor(() => {
        expect(screen.getByRole("combobox", { name: "Jump to server, channel, or conversation" })).toBeTruthy()
      })
      await new Promise((resolve) => setTimeout(resolve, 30))
      let events = (await analytics.flushAndRead()).filter((e) => e.name === "quick_switcher.open")
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        kind: "operation",
        name: "quick_switcher.open",
        surface: "palette",
        outcome: "ok",
      })
      expect(["cold", "warm"]).toContain(events[0]?.target)

      // Dismiss and reopen in new-tab mode -> surface "new_tab", target "warm" (chunk already loaded)
      fireEvent.keyDown(window, { key: "k", metaKey: true })
      act(() => { openQuickSwitcherForNewTab() })
      await waitFor(() => expect(screen.getByRole("heading", { name: "New tab" })).toBeTruthy())
      await new Promise((resolve) => setTimeout(resolve, 30))
      events = (await analytics.flushAndRead()).filter((e) => e.name === "quick_switcher.open")
      expect(events).toContainEqual(expect.objectContaining({
        kind: "operation",
        name: "quick_switcher.open",
        surface: "new_tab",
        target: "warm",
        outcome: "ok",
      }))

      // Controlled open -> close before paint cancels without emitting a bogus event
      const controlled = render(
        <QueryClientProvider client={client}>
          <QuickSwitcherDialog open={false} onOpenChange={vi.fn()} />
        </QueryClientProvider>,
      )
      controlled.rerender(
        <QueryClientProvider client={client}>
          <QuickSwitcherDialog open onOpenChange={vi.fn()} />
        </QueryClientProvider>,
      )
      controlled.rerender(
        <QueryClientProvider client={client}>
          <QuickSwitcherDialog open={false} onOpenChange={vi.fn()} />
        </QueryClientProvider>,
      )
      await new Promise((resolve) => setTimeout(resolve, 30))
      const afterCancel = (await analytics.flushAndRead()).filter((e) => e.name === "quick_switcher.open")
      expect(afterCancel).toHaveLength(0)
      controlled.unmount()
    } finally {
      view.unmount()
      client.clear()
      analytics.restore()
    }
  })

  it("emits bounded search.query without phase spans for onChange and applyPrefix, and cancels on unmount", async () => {
    const analytics = captureAnalyticsBeaconEvents()
    const view = render(
      <QuickSwitcherPalette
        items={SAMPLE_ITEMS}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    const flushFrames = async () => {
      await act(async () => {
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        })
      })
    }
    try {
      const input = screen.getByRole("combobox", { name: "Jump to server, channel, or conversation" })
      fireEvent.change(input, { target: { value: "gen" } })
      await flushFrames()
      const typedEvents = await analytics.flushAndRead()
      expect(typedEvents.map((e) => [e.name, e.surface, e.target])).toEqual([
        ["search.query", "quick_switcher", "warm"],
      ])

      fireEvent.click(screen.getByRole("button", { name: /People/i }))
      expect(input).toHaveValue("@gen")
      await flushFrames()
      const prefixEvents = await analytics.flushAndRead()
      expect(prefixEvents.map((e) => [e.name, e.surface, e.target])).toEqual([
        ["search.query", "quick_switcher", "warm"],
      ])

      // Clearing search cancels without emitting, and unmounting mid-query cancels before paint.
      fireEvent.click(screen.getByRole("button", { name: "Clear search" }))
      fireEvent.change(input, { target: { value: "unmounted" } })
      view.unmount()
      await flushFrames()
      expect(await analytics.flushAndRead()).toEqual([])
    } finally {
      analytics.restore()
    }
  })
})
