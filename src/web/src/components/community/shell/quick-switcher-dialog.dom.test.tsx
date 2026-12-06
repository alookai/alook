import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import {
  filterQuickSwitcherItems,
  QuickSwitcherPalette,
  type QuickSwitcherItem,
} from "./quick-switcher-dialog"

const SAMPLE_ITEMS: QuickSwitcherItem[] = [
  { id: "home:friends", kind: "home", label: "Friends", subtitle: "Home", href: "/c/me", keywords: "contacts" },
  { id: "home:bots", kind: "home", label: "My Bots", subtitle: "Home", href: "/c/me/bots", keywords: "agents" },
  { id: "ch:1", kind: "channel", label: "design-chat", subtitle: "Workspace", href: "/c/channels/s1/ch1" },
  { id: "ch:2", kind: "forum", label: "design-issues", subtitle: "Workspace", href: "/c/channels/s1/ch2" },
  { id: "dm:1", kind: "dm", label: "Alice", subtitle: "Direct Messages", href: "/c/me/dm1", keywords: "Alice#0001" },
]

describe("QuickSwitcherPalette", () => {
  it("ranks exact and prefix matches above substring and keyword matches", () => {
    const ranked = filterQuickSwitcherItems(SAMPLE_ITEMS, "design")
    expect(ranked.map((item) => item.label)).toEqual(["design-chat", "design-issues"])

    const keyword = filterQuickSwitcherItems(SAMPLE_ITEMS, "agents")
    expect(keyword.map((item) => item.label)).toEqual(["My Bots"])
  })

  it("filters live as the user types and navigates with ArrowDown + Enter", () => {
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
    fireEvent.change(input, { target: { value: "design" } })

    const options = screen.getAllByRole("option")
    expect(options).toHaveLength(2)
    expect(options[0]).toHaveAttribute("aria-selected", "true")

    fireEvent.keyDown(input, { key: "ArrowDown" })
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
    expect(screen.getByText(/No matching servers, channels, or conversations/)).toBeInTheDocument()
  })
})
