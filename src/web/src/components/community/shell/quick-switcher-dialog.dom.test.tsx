import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { openQuickSwitcher, useQuickSwitcherShortcut } from "@/hooks/use-quick-switcher-shortcut"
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
  { id: "dm:1", kind: "dm", label: "Alice", href: "/c/me/dm1", keywords: "Alice#0001" },
  { id: "server:1", kind: "server", label: "Alook", serverId: "s1", serverInitial: "A", href: "/c/channels/s1" },
]

describe("QuickSwitcherPalette", () => {
  it("supports multi-token queries, prefix sigils (/, #, @), threads, and keyword matches", () => {
    const ranked = filterQuickSwitcherItems(SAMPLE_ITEMS, "design")
    expect(ranked.map((item) => item.label)).toEqual(["design-chat", "design-issues", "Spotlight motion spec"])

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

  it("enforces per-section quotas on empty query so many DMs never crowd out channels", () => {
    const manyDms: QuickSwitcherItem[] = Array.from({ length: 45 }, (_, i) => ({
      id: `dm:${i}`,
      kind: "dm",
      label: `Person ${i}`,
      href: `/c/me/dm${i}`,
    }))
    const withChannel: QuickSwitcherItem[] = [
      ...manyDms,
      { id: "ch:general", kind: "channel", label: "general", subtitle: "Alook", serverId: "s1", serverInitial: "A", href: "/c/channels/s1/c1" },
    ]
    const defaults = filterQuickSwitcherItems(withChannel, "")
    expect(defaults.some((item) => item.id === "ch:general")).toBe(true)
    expect(defaults.filter((item) => item.kind === "dm")).toHaveLength(5)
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
    expect(options).toHaveLength(3)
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
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(SAMPLE_ITEMS[3])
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
