import React from "react"
import { createPortal } from "react-dom"
import { createStore } from "@tanstack/react-store"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import type { ScrollIndicatorState } from "@/hooks/community/use-conversation-scroll"
import { MAX_FORWARDED_MESSAGES } from "@alook/shared"
import { ComposerAccessoryRail, MessageSelectionFooter } from "./composer-accessory-rail"
import { ConversationFooterShell, ConversationFooterSlotProvider, useConversationFooterSlot } from "./conversation-footer-shell"

vi.mock("@/components/ui/number-ticker", () => ({
  NumberTicker: ({ value }: { value: number }) => React.createElement("span", null, value),
}))

describe("ComposerAccessoryRail geometry", () => {
  it("keeps present repeatable without loading presentation and retains failure retry alongside Jump to my last message", () => {
    const onScroll = vi.fn(), onJumpToMyLastMessage = vi.fn()
    const view = (error: boolean, mode: "scroll" | "jump" = "jump") => <ComposerAccessoryRail typingNames={[]}
      scrollCount={0} scrollMode={mode} onScroll={onScroll} scrollError={error}
      myLastMessageDirection="above" onJumpToMyLastMessage={onJumpToMyLastMessage} />
    const renderer = render(view(false))
    const rail = renderer.getByTestId(tid.composerAccessoryRail)
    const present = renderer.getByRole("button", { name: "Jump to present" })
    expect(present).toBeEnabled()
    expect(present).not.toHaveAttribute("aria-busy", "true")
    expect(renderer.queryByRole("status")).toBeNull()
    fireEvent.click(present)
    fireEvent.click(present)
    expect(onScroll).toHaveBeenCalledTimes(2)
    renderer.rerender(view(true))
    expect(renderer.getByTestId(tid.composerAccessoryRail)).toBe(rail)
    expect(rail).toHaveStyle({ height: "32px" })
    fireEvent.click(renderer.getByRole("button", { name: "Could not load recent messages. Retry" }))
    expect(onScroll).toHaveBeenCalledTimes(3)
    fireEvent.click(renderer.getByRole("button", { name: "Jump to my last message" }))
    expect(onJumpToMyLastMessage).toHaveBeenCalledOnce()
    renderer.rerender(view(false, "scroll"))
    expect(renderer.queryByTestId(tid.scrollToPresent)).toBeNull()
  })

  it("retains the typing status and independent actions while the center joins and leaves Jump to my last message", () => {
    const onJump = vi.fn(), onScroll = vi.fn()
    const view = (count: number, dir: "above" | "below" | null = "above") => <ComposerAccessoryRail typingNames={["Alice"]} scrollCount={count}
      scrollMode="scroll" onScroll={onScroll} myLastMessageDirection={dir} onJumpToMyLastMessage={onJump} />
    const renderer = render(view(0))
    const typing = renderer.getByRole("status")
    expect(typing).toHaveTextContent("Alice is typing")
    expect(renderer.queryByTestId(tid.scrollToPresent)).toBeNull()
    fireEvent.click(renderer.getByRole("button", { name: "Jump to my last message" }))
    expect(onJump).toHaveBeenCalledOnce()
    expect(onScroll).not.toHaveBeenCalled()
    renderer.rerender(view(4, "above"))
    expect(renderer.getByRole("status")).toBe(typing)
    fireEvent.click(renderer.getByRole("button", { name: "Scroll to bottom, 4 more below" }))
    expect(onScroll).toHaveBeenCalledOnce()
    renderer.rerender(view(0, "below"))
    expect(renderer.getByRole("status")).toBe(typing)
    expect(renderer.getByTestId(tid.scrollToMyLastMessage)).toHaveAttribute("data-direction", "below")
    renderer.rerender(view(0, null))
    expect(renderer.getByRole("status")).toBe(typing)
    expect(renderer.queryByTestId(tid.scrollToMyLastMessage)).toBeNull()
  })

  it("shows Jump to my last message by itself and keeps the present action independent", () => {
    const onJump = vi.fn(), onScroll = vi.fn()
    const view = (dir: "above" | "below" | null, count = 0) => <ComposerAccessoryRail typingNames={[]} scrollCount={count} scrollMode="scroll"
      onScroll={onScroll} myLastMessageDirection={dir} onJumpToMyLastMessage={onJump} />
    const renderer = render(view("above"))
    expect(renderer.getByTestId(tid.composerAccessoryRail)).toBeDefined()
    expect(renderer.queryByTestId(tid.scrollToPresent)).toBeNull()
    fireEvent.click(renderer.getByRole("button", { name: "Jump to my last message" }))
    expect(onJump).toHaveBeenCalledOnce()
    expect(onScroll).not.toHaveBeenCalled()
    renderer.rerender(view("below", 8))
    expect(renderer.getByTestId(tid.scrollToMyLastMessage)).toHaveAttribute("data-direction", "below")
    expect(renderer.getByTestId(tid.scrollToPresent)).toHaveTextContent("8")
    fireEvent.click(renderer.getByRole("button", { name: "Scroll to bottom, 8 more below" }))
    expect(onScroll).toHaveBeenCalledOnce()
    expect(onJump).toHaveBeenCalledOnce()
  })

  it("mounts the accessory rail inside the conversation footer accessory slot", () => {
    function Accessory() {
      const target = useConversationFooterSlot()?.accessoryTarget
      return target ? createPortal(
        <ComposerAccessoryRail typingNames={["Alice"]} scrollCount={2} scrollMode="scroll" onScroll={vi.fn()} />,
        target,
      ) : null
    }
    const renderer = render(
      <ConversationFooterSlotProvider>
        <Accessory />
        <ConversationFooterShell><div>composer</div></ConversationFooterShell>
      </ConversationFooterSlotProvider>,
    )

    const slot = renderer.container.querySelector('[data-slot="community-composer-accessory-slot"]')!
    expect(renderer.getByTestId(tid.composerAccessoryRail).parentElement).toBe(slot)
    expect(renderer.getByTestId(tid.typingIndicator)).toBeInTheDocument()
  })

  it("keeps the shared 32px rail height with scroll-to-present mounted", () => {
    const renderer = render(
      <ComposerAccessoryRail
        typingNames={[]}
        scrollCount={1}
        scrollMode="jump"
        onScroll={vi.fn()}
      />,
    )

    expect(renderer.getByTestId(tid.composerAccessoryRail)).toHaveStyle({ height: "32px" })
    expect(renderer.getByTestId(tid.scrollToPresent)).toBeInTheDocument()
  })

  it("updates scroll count and Jump to my last message visibility from scrollIndicatorStore without re-rendering its parent", () => {
    const store = createStore<ScrollIndicatorState>({
      belowCount: 0,
      trackedMessageVisibility: "visible",
      readingTail: true,
    })
    const onScroll = vi.fn()
    const onJump = vi.fn()
    let parentRenders = 0
    function Parent() {
      parentRenders += 1
      return (
        <ComposerAccessoryRail
          typingNames={[]}
          scrollIndicatorStore={store}
          scrollCount={undefined}
          scrollMode="scroll"
          onScroll={onScroll}
          onJumpToMyLastMessage={onJump}
        />
      )
    }
    const renderer = render(<Parent />)
    expect(parentRenders).toBe(1)
    expect(renderer.queryByTestId(tid.scrollToPresent)).toBeNull()
    expect(renderer.queryByTestId(tid.scrollToMyLastMessage)).toBeNull()

    act(() => {
      store.setState((current) => ({ ...current, belowCount: 4, trackedMessageVisibility: "above", readingTail: false }))
    })

    expect(parentRenders).toBe(1)
    expect(renderer.getByTestId(tid.scrollToPresent)).toHaveTextContent("4")
    expect(renderer.getByTestId(tid.scrollToMyLastMessage)).toHaveAttribute("data-direction", "above")

    act(() => {
      store.setState((current) => ({ ...current, belowCount: 7, trackedMessageVisibility: "below" }))
    })
    expect(parentRenders).toBe(1)
    expect(renderer.getByTestId(tid.scrollToPresent)).toHaveTextContent("7")
    expect(renderer.getByTestId(tid.scrollToMyLastMessage)).toHaveAttribute("data-direction", "below")

    act(() => {
      store.setState((current) => ({ ...current, trackedMessageVisibility: "visible" }))
    })
    expect(parentRenders).toBe(1)
    expect(renderer.queryByTestId(tid.scrollToMyLastMessage)).toBeNull()
  })

  it("disables forward with localized limit aria-label when selection exceeds MAX_FORWARDED_MESSAGES", () => {
    const view = render(
      <MessageSelectionFooter
        selectedCount={MAX_FORWARDED_MESSAGES + 1}
        onCancel={vi.fn()}
        onCopy={vi.fn()}
        onForward={vi.fn()}
        onShare={vi.fn()}
      />,
    )
    const forward = view.getByTestId(tid.messageSelectionForward)
    expect(forward).toBeDisabled()
    expect(forward).toHaveAttribute(
      "aria-label",
      `Forward up to ${MAX_FORWARDED_MESSAGES} messages at a time`,
    )
    view.unmount()
  })
})
