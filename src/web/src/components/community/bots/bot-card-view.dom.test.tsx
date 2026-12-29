import React from "react"
import { createPortal } from "react-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { tid } from "@/lib/community/testids"
import { fireEvent, render, setupUser, within } from "@/test/react-dom-harness"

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

  it("omits the context indicator and bottom bar when offline or usage is absent/invalid", () => {
    const view = render(
      <BotCardView bot={makeBot()} online statusKnown />,
    )
    expect(view.container.querySelector('[data-slot="bot-card-context"]')).toBeNull()
    expect(view.container.querySelector('[data-slot="bot-card-context-bar"]')).toBeNull()

    for (const contextUsage of [
      null,
      { used: 0, limit: 200_000 },
      { used: -10, limit: 200_000 },
      { used: Number.NaN, limit: 200_000 },
    ]) {
      view.rerender(<BotCardView bot={makeBot()} online statusKnown contextUsage={contextUsage} />)
      expect(view.container.querySelector('[data-slot="bot-card-context"]')).toBeNull()
      expect(view.container.querySelector('[data-slot="bot-card-context-bar"]')).toBeNull()
    }

    // Fail-closed when bot is offline even if contextUsage is passed directly
    view.rerender(
      <BotCardView
        bot={makeBot()}
        online={false}
        statusKnown
        contextUsage={{ used: 42_500, limit: 272_000 }}
      />,
    )
    expect(view.container.querySelector('[data-slot="bot-card-context"]')).toBeNull()
    expect(view.container.querySelector('[data-slot="bot-card-context-bar"]')).toBeNull()
  })

  it("renders bottom-edge bar in a rounded-inherit clip wrapper with font-sans tabular-nums across thresholds", () => {
    const onClick = vi.fn()
    const view = render(
      <BotCardView
        bot={makeBot({ lastRefreshContextAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString() })}
        online
        statusKnown
        onClick={onClick}
        contextUsage={{ used: 42_500, limit: 272_000 }}
      />,
    )

    const card = view.container.querySelector<HTMLElement>('[data-shell="cassette"]')!
    expect(card).toHaveClass("relative")

    const modelRow = view.getByTestId(tid.botCardModel)
    expect(modelRow).toHaveClass("tabular-nums")
    expect(modelRow).not.toHaveClass("font-mono")
    expect(modelRow.querySelectorAll(".font-mono")).toHaveLength(0)

    const ctx = view.container.querySelector<HTMLElement>('[data-slot="bot-card-context"]')!
    const value = view.container.querySelector<HTMLElement>('[data-slot="bot-card-context-value"]')!
    const barWrap = view.container.querySelector<HTMLElement>('[data-slot="bot-card-context-bar"]')!
    expect(ctx).not.toBeNull()
    expect(ctx).toHaveAttribute("title", "Chat memory: 16% full (42,500 / 272,000 tokens)")
    expect(ctx).toHaveClass("font-sans", "tabular-nums", "col-start-2", "row-start-2")
    expect(ctx).not.toHaveClass("font-mono")
    expect(ctx.querySelectorAll(".font-mono")).toHaveLength(0)
    const contextLabel = within(ctx).getByText("Chat memory")
    expect(contextLabel).toHaveClass("@md:sr-only")
    expect(contextLabel).not.toHaveClass("sm:hidden", "hidden")
    const slash = within(value).getByText("/")
    expect(slash).not.toHaveAttribute("aria-hidden")
    expect(ctx).toHaveTextContent("42.5K / 272K")
    expect(value).toHaveClass("text-muted-foreground")

    expect(barWrap).toHaveClass("pointer-events-none", "absolute", "inset-0", "overflow-hidden")
    expect(barWrap.style.borderRadius).toBe("inherit")
    expect(barWrap.contains(view.getByRole("progressbar", { name: "Current chat memory used" }))).toBe(true)
    expect(barWrap.querySelector('[data-slot="progress-indicator"]')).toHaveClass("bg-foreground/35")

    // Clicking the read-only context label still activates the card click
    fireEvent.click(ctx)
    expect(onClick).toHaveBeenCalledTimes(1)

    // Exact boundary 79%: stays neutral
    view.rerender(
      <BotCardView bot={makeBot()} online statusKnown contextUsage={{ used: 79_000, limit: 100_000 }} />,
    )
    expect(view.container.querySelector('[data-slot="progress-indicator"]')).toHaveClass("bg-foreground/35")
    expect(view.container.querySelector('[data-slot="bot-card-context-value"]'))
      .toHaveTextContent("79K / 100K")
    expect(view.container.querySelector('[data-slot="bot-card-context-value"]'))
      .toHaveClass("text-muted-foreground")

    // Exact boundary 80% & 89%: muted amber bar, calm muted text
    for (const [used, label, pct] of [[80_000, "80K / 100K", 80], [89_000, "89K / 100K", 89]] as const) {
      view.rerender(
        <BotCardView bot={makeBot()} online statusKnown contextUsage={{ used, limit: 100_000 }} />,
      )
      expect(view.container.querySelector('[data-slot="bot-card-context"]'))
        .toHaveAttribute("title", `Chat memory: ${pct}% full (${used.toLocaleString()} / 100,000 tokens)`)
      expect(view.container.querySelector('[data-slot="progress-indicator"]')).toHaveClass("bg-warning/85")
      const val = view.container.querySelector('[data-slot="bot-card-context-value"]')!
      expect(val).toHaveTextContent(label)
      expect(val).toHaveClass("text-muted-foreground")
    }

    // Exact boundary 90%: muted warm red bar and text
    view.rerender(
      <BotCardView bot={makeBot()} online statusKnown contextUsage={{ used: 90_000, limit: 100_000 }} />,
    )
    expect(view.container.querySelector('[data-slot="bot-card-context"]'))
      .toHaveAttribute("title", "Chat memory: 90% full (90,000 / 100,000 tokens)")
    expect(view.container.querySelector('[data-slot="progress-indicator"]')).toHaveClass("bg-destructive/85")
    expect(view.container.querySelector('[data-slot="bot-card-context-value"]')).toHaveTextContent("90K / 100K")
    expect(view.container.querySelector('[data-slot="bot-card-context-value"]')).toHaveClass("text-destructive/80")

    // Overflow clamping when used > limit (clamps to 100%, destructive tone)
    view.rerender(
      <BotCardView bot={makeBot()} online statusKnown contextUsage={{ used: 240_000, limit: 200_000 }} />,
    )
    expect(view.container.querySelector('[data-slot="bot-card-context"]'))
      .toHaveAttribute("title", "Chat memory: 100% full (240,000 / 200,000 tokens)")
    expect(view.getByRole("progressbar", { name: "Current chat memory used" }))
      .toHaveAttribute("aria-valuenow", "100")
    expect(view.container.querySelector('[data-slot="progress-indicator"]')).toHaveClass("bg-destructive/85")
    expect(view.container.querySelector('[data-slot="bot-card-context-value"]')).toHaveTextContent("240K / 200K")
    expect(view.container.querySelector('[data-slot="bot-card-context-value"]')).toHaveClass("text-destructive/80")
  })

  it("omits bottom bar when limit is missing/non-positive and locks mobile col-start-2 with model mismatch", () => {
    const onClick = vi.fn()
    const mismatchBot = makeBot({
      machineId: "m1",
      runtime: "agy",
      runtimeConfigRevision: 1,
      modelName: "claude-opus-5.5-high",
      lastRefreshContextAt: new Date(Date.now() - 17 * 60 * 60 * 1000).toISOString(),
      modelObservation: {
        agentId: "bot_1",
        machineId: "m1",
        backendId: "agy",
        runtimeConfigRevision: 1,
        sessionInstanceId: "s1",
        model: "gemini-4-neon-high",
        source: "response",
        observedAt: "2026-12-27T09:58:00.000Z",
      },
    })
    const view = render(
      <BotCardView
        bot={mismatchBot}
        online
        statusKnown
        onClick={onClick}
        contextUsage={{ used: 64_200, limit: null }}
      />,
    )
    const ctx = view.container.querySelector<HTMLElement>('[data-slot="bot-card-context"]')!
    expect(ctx).toHaveAttribute("title", "Chat memory: 64,200 tokens")
    expect(ctx).toHaveClass("font-sans", "tabular-nums", "col-start-2", "row-start-3")
    expect(ctx.querySelectorAll(".font-mono")).toHaveLength(0)
    const noLimitLabel = within(ctx).getByText("Chat memory")
    expect(noLimitLabel).toHaveClass("@md:sr-only")
    expect(noLimitLabel).not.toHaveClass("sm:hidden", "hidden")
    expect(ctx).toHaveTextContent("64.2K")
    expect(view.queryByRole("progressbar")).toBeNull()
    expect(view.container.querySelector('[data-slot="bot-card-context-bar"]')).toBeNull()
    expect(view.getByTestId(tid.botCardModel)).toHaveTextContent("Using gemini-4-neon-high")
    expect(view.getByText("Awake 17h")).toBeInTheDocument()

    fireEvent.click(ctx)
    expect(onClick).toHaveBeenCalledTimes(1)

    view.rerender(
      <BotCardView
        bot={mismatchBot}
        online
        statusKnown
        onClick={onClick}
        contextUsage={{ used: 64_200, limit: 0 }}
      />,
    )
    expect(view.queryByRole("progressbar")).toBeNull()
    expect(view.container.querySelector('[data-slot="bot-card-context-bar"]')).toBeNull()
    expect(view.container.querySelector('[data-slot="bot-card-context"]')).toHaveTextContent("64.2K")
  })
})
