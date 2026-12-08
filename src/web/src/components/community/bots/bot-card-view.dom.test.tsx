import React from "react"
import { createPortal } from "react-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { tid } from "@/lib/community/testids"
import { fireEvent, render, setupUser } from "@/test/react-dom-harness"

vi.mock("@/components/avatar", () => ({
  AgentAvatar: ({ name }: { name: string }) => <span data-testid="avatar">{name[0]}</span>,
}))

vi.mock("@/components/brand/provider-logo", () => ({
  ProviderLogo: () => <span data-testid="provider-logo" />,
}))

import { BotCardView } from "./bot-card-view"

type BotCardProps = React.ComponentProps<typeof BotCardView>["bot"]

function makeBot(overrides: Partial<BotCardProps> = {}): BotCardProps {
  return {
    id: "bot_1",
    name: "Blake",
    image: null,
    runtime: "claude",
    modelName: "claude-opus-4-6",
    lastRefreshContextAt: null,
    ...overrides,
  }
}

describe("BotCardView", () => {
  beforeEach(() => {
    window.getSelection()?.removeAllRanges()
  })

  it("stays non-interactive when onClick is omitted", () => {
    const view = render(
      <BotCardView bot={makeBot()} online statusKnown />,
    )
    const card = view.container.querySelector('[data-shell="cassette"]')
    expect(card).not.toBeNull()
    expect(card).not.toHaveAttribute("role")
    expect(card).not.toHaveAttribute("tabindex")
    expect(card).not.toHaveAttribute("aria-label")
    expect(card).not.toHaveClass("cursor-pointer")
  })

  it("activates on card body click and keyboard Enter/Space without nested buttons", async () => {
    const onClick = vi.fn()
    const onStatusAction = vi.fn()
    const view = render(
      <BotCardView
        bot={makeBot()}
        online
        statusKnown
        onClick={onClick}
        statusAction={<button type="button" onClick={onStatusAction}>Bring online</button>}
        actions={<button type="button" aria-label="Bot actions">Menu</button>}
      />,
    )

    const card = view.container.querySelector('[data-shell="cassette"]')!
    const primaryButton = view.getByRole("button", { name: "Chat with Blake" })
    expect(primaryButton.tagName).toBe("BUTTON")
    expect(card).toHaveClass("cursor-pointer")
    expect(card.querySelectorAll("button button")).toHaveLength(0)
    expect(card).not.toHaveAttribute("role", "button")

    fireEvent.click(view.getByText("Blake"))
    fireEvent.click(view.getByTestId(tid.botCardModel))
    fireEvent.click(card)
    expect(onClick).toHaveBeenCalledTimes(3)

    const user = setupUser()
    primaryButton.focus()
    expect(primaryButton).toHaveFocus()
    await user.keyboard("{Enter}")
    await user.keyboard(" ")
    expect(onClick).toHaveBeenCalledTimes(5)

    const statusButton = view.getByRole("button", { name: "Bring online" })
    statusButton.focus()
    await user.keyboard("{Enter}")
    await user.keyboard(" ")
    expect(onStatusAction).toHaveBeenCalledTimes(2)
    expect(onClick).toHaveBeenCalledTimes(5)
  })

  it("suppresses card click when text is selected or modifiers are held", () => {
    const onClick = vi.fn()
    const view = render(
      <BotCardView bot={makeBot()} online statusKnown onClick={onClick} />,
    )
    const nameNode = view.getByText("Blake")

    const selectionSpy = vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      toString: () => "Blake",
    } as Selection)
    fireEvent.click(nameNode)
    expect(onClick).not.toHaveBeenCalled()

    selectionSpy.mockReturnValue({
      isCollapsed: true,
      toString: () => "",
    } as Selection)
    fireEvent.click(nameNode, { metaKey: true })
    fireEvent.click(nameNode, { ctrlKey: true })
    fireEvent.click(nameNode, { shiftKey: true })
    fireEvent.click(nameNode, { altKey: true })
    fireEvent.click(nameNode, { button: 1 })
    expect(onClick).not.toHaveBeenCalled()

    fireEvent.click(nameNode)
    expect(onClick).toHaveBeenCalledTimes(1)
    selectionSpy.mockRestore()
  })

  it("isolates enabled and disabled statusAction buttons from card click", () => {
    const onClick = vi.fn()
    const onActivate = vi.fn()
    const view = render(
      <BotCardView
        bot={makeBot()}
        online={false}
        statusKnown
        onClick={onClick}
        statusAction={<button type="button" onClick={onActivate}>Activate</button>}
      />,
    )

    fireEvent.click(view.getByRole("button", { name: "Activate" }))
    expect(onActivate).toHaveBeenCalledTimes(1)
    expect(onClick).not.toHaveBeenCalled()

    // Simulate a click landing on the statusAction wrapper when the button is
    // disabled with `pointer-events-none`.
    view.rerender(
      <BotCardView
        bot={makeBot()}
        online={false}
        statusKnown
        onClick={onClick}
        statusAction={<button type="button" disabled>Activate</button>}
      />,
    )
    const statusButton = view.getByRole("button", { name: "Activate" })
    fireEvent.click(statusButton.parentElement!)
    expect(onClick).not.toHaveBeenCalled()
  })

  it("ignores clicks from the overflow trigger and portaled menu items", () => {
    const onClick = vi.fn()
    const onEdit = vi.fn()
    const view = render(
      <BotCardView
        bot={makeBot()}
        online
        statusKnown
        onClick={onClick}
        actions={(
          <div>
            <button type="button" aria-label="Bot actions">More</button>
            {createPortal(
              <div data-testid="portaled-menu">
                <button type="button" onClick={onClick}>Chat</button>
                <button type="button" onClick={onEdit}>Edit</button>
                <div data-testid="portaled-menu-backdrop">Outside menu item</div>
              </div>,
              document.body,
            )}
          </div>
        )}
      />,
    )

    fireEvent.click(view.getByRole("button", { name: "Bot actions" }))
    expect(onClick).not.toHaveBeenCalled()

    // Portaled nodes are outside the card DOM subtree, so React synthetic bubbling
    // must not trigger card click even when menu items do not call stopPropagation.
    fireEvent.click(view.getByRole("button", { name: "Edit" }))
    fireEvent.click(view.getByTestId("portaled-menu-backdrop"))
    expect(onEdit).toHaveBeenCalledTimes(1)
    expect(onClick).not.toHaveBeenCalled()

    // Clicking the portaled Chat item must invoke chatWithBot once, never twice.
    fireEvent.click(view.getByRole("button", { name: "Chat" }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})
