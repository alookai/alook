import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { openQuickSwitcher, useQuickSwitcherShortcut } from "@/hooks/community/use-quick-switcher-shortcut"
import {
  filterQuickSwitcherItems,
  QuickSwitcherDialog,
  QuickSwitcherPalette,
  type QuickSwitcherItem,
} from "./quick-switcher-dialog"

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}))

vi.mock("@/hooks/community/use-channel-ref-directory", () => ({
  useChannelRefDirectory: () => ({ directory: [] }),
}))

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

  it("renders flat self-contained rows with no grouping titles, touch-safe scroll container, and ignores touch pointermove", () => {
    render(
      <QuickSwitcherPalette
        items={SAMPLE_ITEMS}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    )

    // No grouping section headers (Channels / Threads / Direct Messages / Servers / Home)
    expect(screen.queryByRole("group")).toBeNull()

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
})
