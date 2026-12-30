import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import React from "react"
import { act, fireEvent, type RenderResult } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { preloadMessageRichBlocks } from "./message-rich-blocks-lazy"

beforeAll(async () => {
  await preloadMessageRichBlocks()
})

const defaultActors = [
  { userId: "user_1", profile: { id: "user_1", name: "Alice", discriminator: "0001", avatar: "A", avatarVersion: 0 } },
  { userId: "user_2", profile: { id: "user_2", name: "Bob", discriminator: "0002", avatar: "B", avatarVersion: 0 } },
]
const dialogMocks = vi.hoisted(() => ({
  props: vi.fn(),
  useReactionDetails: vi.fn(),
  actorsOverride: null as Array<{ userId: string; profile: { id: string; name: string; discriminator: string; avatar: string; avatarVersion: number } }> | null,
  isLoading: false,
}))

vi.mock("@/hooks/community/use-reaction-details", () => ({
  useReactionDetails: (...args: unknown[]) => {
    dialogMocks.useReactionDetails(...args)
    return {
      data: {
        messageId: "message_1",
        scope: { kind: "server", serverId: "server_1", channelId: "channel_1" },
        actors: dialogMocks.actorsOverride ?? defaultActors,
      },
      isLoading: dialogMocks.isLoading,
    }
  },
}))
vi.mock("@/lib/community-db/projections", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useCanonicalCommunityProfile: () => undefined,
}))
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children, ...props }: { open: boolean; children: React.ReactNode }) => {
    dialogMocks.props({ open, ...props })
    return React.createElement("div", {
      "data-mock-dialog": "",
      "data-open": String(open),
    }, open ? children : null)
  },
  DialogContent: ({ children, finalFocus, ...props }: React.ComponentProps<"div"> & {
    finalFocus?: boolean
  }) => React.createElement("div", {
    ...props,
    "data-mock-dialog-content": "",
    "data-final-focus": String(finalFocus),
  }, children),
  DialogHeader: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children),
  DialogTitle: ({ children, ...props }: { children: React.ReactNode }) => React.createElement("h2", props, children),
  DialogDescription: ({ children, render: renderProp, ...props }: { children: React.ReactNode; render?: React.ReactElement }) =>
    React.createElement(renderProp ? "div" : "p", props, children),
}))
vi.mock("@/components/ui/tabs", () => ({
  Tabs: ({ children, value }: { children: React.ReactNode; value: string }) =>
    React.createElement("div", { "data-mock-tabs": "", "data-value": value }, children),
  TabsList: ({ children, size: _size, ...props }: { children: React.ReactNode; size?: string }) =>
    React.createElement("div", { role: "tablist", ...props }, children),
  TabsTrigger: ({ children, ...props }: React.ComponentProps<"button">) =>
    React.createElement("button", props, children),
}))
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
  TooltipTrigger: ({ render }: { render: React.ReactNode }) => render,
  TooltipContent: ({ children }: { children: React.ReactNode }) => React.createElement("span", null, children),
}))

import {
  MessageReactions,
  reconcileReactionSelection,
  resolveReactionFinalFocus,
  restoreReactionFocus,
} from "./message-reactions"
import { tid } from "@/lib/community/testids"

const reactions = [
  { emoji: "👍", count: 1, me: false, userIds: ["user_1"] },
  { emoji: "🔥", count: 1, me: true, userIds: ["user_2"] },
]

function renderReactions(
  onToggleReaction = vi.fn(),
  reactionItems = reactions,
) {
  const renderer = render(React.createElement(MessageReactions, {
    messageId: "message_1",
    authorName: "Alice",
    messagePreview: "A deliberately long message preview",
    reactions: reactionItems,
    hoverCapable: false,
    tooltipActive: false,
    onToggleReaction,
  }))
  return { renderer, onToggleReaction }
}

function byTestId(renderer: RenderResult, testId: string) {
  const element = renderer.container.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
  if (!element) throw new Error(`Expected test id ${testId}`)
  return element
}

function reactionChip(renderer: RenderResult, emoji: string) {
  return byTestId(renderer, tid.reactionChip("message_1", emoji)) as HTMLButtonElement
}

function openDetails(renderer: RenderResult, emoji: string) {
  fireEvent.pointerDown(reactionChip(renderer, emoji), {
    pointerType: "touch",
    clientX: 10,
    clientY: 10,
  })
  act(() => vi.advanceTimersByTime(450))
}

function currentDialogProps() {
  return dialogMocks.props.mock.calls.at(-1)?.[0] as {
    onOpenChange: (open: boolean) => void
    onOpenChangeComplete: (open: boolean) => void
  }
}

describe("MessageReactions", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it("keeps a normal chip click as the exact toggle action", () => {
    const { renderer, onToggleReaction } = renderReactions()
    fireEvent.click(reactionChip(renderer, "👍"))
    expect(onToggleReaction).toHaveBeenCalledWith("👍")
  })

  it("opens details after a stationary hold without firing the trailing click", () => {
    vi.useFakeTimers()
    const { renderer, onToggleReaction } = renderReactions()
    const chip = reactionChip(renderer, "🔥")
    fireEvent.pointerDown(chip, { pointerType: "touch", clientX: 10, clientY: 10 })
    act(() => vi.advanceTimersByTime(449))
    expect(renderer.container.querySelector("[data-mock-dialog]")?.getAttribute("data-open"))
      .toBe("false")
    act(() => vi.advanceTimersByTime(1))
    expect(renderer.container.querySelector("[data-mock-dialog]")?.getAttribute("data-open"))
      .toBe("true")
    fireEvent.click(chip)
    expect(onToggleReaction).not.toHaveBeenCalled()
  })

  it("cancels both the hold and trailing toggle when the finger scrolls", () => {
    vi.useFakeTimers()
    const { renderer, onToggleReaction } = renderReactions()
    const chip = reactionChip(renderer, "👍")
    fireEvent.pointerDown(chip, { pointerType: "touch", clientX: 10, clientY: 10 })
    fireEvent.pointerMove(chip, { pointerType: "touch", clientX: 10, clientY: 25 })
    act(() => vi.advanceTimersByTime(500))
    expect(renderer.container.querySelector("[data-mock-dialog]")?.getAttribute("data-open"))
      .toBe("false")
    fireEvent.click(chip)
    expect(onToggleReaction).not.toHaveBeenCalled()
  })

  it("still toggles a reaction on mobile short tap when lostpointercapture fires after pointerup", () => {
    vi.useFakeTimers()
    const { renderer, onToggleReaction } = renderReactions()
    const chip = reactionChip(renderer, "👍")
    fireEvent.pointerDown(chip, { pointerType: "touch", clientX: 10, clientY: 10 })
    fireEvent.pointerUp(chip, { pointerType: "touch", clientX: 10, clientY: 10 })
    fireEvent(chip, new Event("lostpointercapture", { bubbles: true }))
    fireEvent.click(chip)
    expect(onToggleReaction).toHaveBeenCalledWith("👍")
  })

  it("renders a reaction tab rail with an accessible label and active tab", () => {
    vi.useFakeTimers()
    const { renderer } = renderReactions()
    openDetails(renderer, "👍")
    const rail = byTestId(renderer, tid.reactionScroller("message_1"))
    const tablist = rail.querySelector('[role="tablist"]')!
    expect(tablist).not.toBeNull()
    expect(tablist.getAttribute("aria-label")).toBe("Reaction types")
    expect(rail.className).toContain("overflow-x-auto")
    expect(rail.className).toContain("py-2")
    expect(rail.className).not.toContain("bg-transparent!")
    expect(rail.className).not.toContain("scroll-fade-x")
    expect(rail.className).not.toContain("h-11!")
    const tab = byTestId(renderer, tid.reactionTab("👍"))
    expect(tab).toBeInTheDocument()
    expect(tab.className).not.toContain("h-11!")
    expect(tab.className).not.toContain("data-active:bg-accent!")
  })

  it("uses the message author and renders the message body in its header", () => {
    vi.useFakeTimers()
    const { renderer } = renderReactions()
    openDetails(renderer, "👍")
    const title = renderer.container.querySelector("h2")!
    const description = renderer.container.querySelector("p")!
    const renderedBody = renderer.container.querySelector("[data-community-message-body]")!
    expect(title.textContent).toBe("Alice")
    expect(description.textContent).toBe("A deliberately long message preview")
    expect(renderedBody.textContent).toContain("A deliberately long message preview")
  })

  it("renders rich markdown and inline code instead of raw plain text in the dialog header", () => {
    vi.useFakeTimers()
    const view = render(React.createElement(MessageReactions, {
      messageId: "message_1",
      authorName: "Gus",
      messagePreview: "Consolidate **shared** `Tabs` for @Claudette#5211",
      reactions,
      hoverCapable: false,
      tooltipActive: false,
    }))
    openDetails(view, "👍")
    const renderedBody = view.container.querySelector("[data-community-message-body]")!
    expect(renderedBody).toBeInTheDocument()
    expect(renderedBody.querySelector('[data-streamdown="strong"]')?.textContent).toBe("shared")
    expect(renderedBody.querySelector("code")?.textContent).toBe("Tabs")
  })

  it("renders attachments without placeholder body text for attachment-only messages", () => {
    vi.useFakeTimers()
    const view = render(React.createElement(MessageReactions, {
      messageId: "message_1",
      authorName: "Gus",
      messagePreview: "",
      attachments: [
        {
          id: "att_1",
          kind: "file",
          name: "spec.md",
          url: "https://example.com/spec.md",
          size: "2 KB",
          sizeBytes: 2048,
          contentType: "text/markdown",
        },
      ],
      reactions,
      hoverCapable: false,
      tooltipActive: false,
    }))
    openDetails(view, "👍")
    const preview = view.container.querySelector("[data-reaction-message-preview]")!
    expect(preview.textContent).toContain("spec.md")
    expect(preview.querySelector("[data-community-message-body]")).toBeNull()
  })

  it("uses the shared 32px identity row for authorized reactors", () => {
    vi.useFakeTimers()
    const { renderer } = renderReactions()
    openDetails(renderer, "👍")
    const text = byTestId(renderer, tid.reactionMember("user_1")).textContent
    expect(text).toContain("Alice")
    expect(text).toContain("#0001")
  })

  it("keeps an unauthorized actor on the unavailable-member fallback", () => {
    vi.useFakeTimers()
    const unknownReactions = [{ emoji: "👀", count: 1, me: false, userIds: ["user_3"] }]
    const { renderer } = renderReactions(vi.fn(), unknownReactions)
    openDetails(renderer, "👀")
    const text = byTestId(renderer, tid.reactionMember("user_3")).textContent
    expect(text).toContain("Member unavailable")
    expect(text).not.toContain("#000")
  })

  it("restores the connected initiating chip after the dialog finishes closing", () => {
    vi.useFakeTimers()
    const { renderer } = renderReactions()
    const chip = reactionChip(renderer, "👍")
    const focus = vi.spyOn(chip, "focus")
    fireEvent.pointerDown(chip, { pointerType: "touch", clientX: 10, clientY: 10 })
    act(() => vi.advanceTimersByTime(450))
    expect(renderer.container.querySelector("[data-mock-dialog-content]")
      ?.getAttribute("data-final-focus")).toBe("false")
    act(() => currentDialogProps().onOpenChange(false))
    expect(focus).not.toHaveBeenCalled()
    act(() => currentDialogProps().onOpenChangeComplete(false))
    expect(focus).toHaveBeenCalledOnce()
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
  })

  it("restores the reaction group itself when the initiating chip disappeared", () => {
    vi.useFakeTimers()
    const { renderer, onToggleReaction } = renderReactions()
    const chip = reactionChip(renderer, "👍")
    const group = byTestId(renderer, tid.reactionGroup("message_1"))
    const focus = vi.spyOn(group, "focus")
    fireEvent.pointerDown(chip, { pointerType: "touch", clientX: 10, clientY: 10 })
    act(() => vi.advanceTimersByTime(450))
    renderer.rerender(React.createElement(MessageReactions, {
      messageId: "message_1",
      authorName: "Alice",
      messagePreview: "A deliberately long message preview",
      reactions: [],
      hoverCapable: false,
      tooltipActive: false,
      onToggleReaction,
    }))
    expect(chip.isConnected).toBe(false)
    act(() => currentDialogProps().onOpenChangeComplete(false))
    expect(focus).toHaveBeenCalledOnce()
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
  })

  it("cancels pending mobile reaction long-press on window blur", () => {
    vi.useFakeTimers()
    const { renderer } = renderReactions()
    const chip = reactionChip(renderer, "👍")
    fireEvent.pointerDown(chip, { pointerType: "touch", clientX: 10, clientY: 10 })
    act(() => {
      window.dispatchEvent(new Event("blur"))
      vi.advanceTimersByTime(500)
    })
    expect(renderer.container.querySelector("[data-mock-dialog-content]")).toBeNull()
  })
})

describe("reconcileReactionSelection", () => {
  it("keeps the selected emoji while it remains live", () => {
    expect(reconcileReactionSelection(["👍", "🔥"], ["👍", "🔥", "🎉"], "🔥")).toBe("🔥")
  })

  it("selects the stable neighboring tab when the selected emoji disappears", () => {
    expect(reconcileReactionSelection(["👍", "🔥", "🎉"], ["👍", "🎉"], "🔥")).toBe("🎉")
    expect(reconcileReactionSelection(["👍", "🔥"], ["👍"], "🔥")).toBe("👍")
  })

  it("closes selection when the final reaction disappears", () => {
    expect(reconcileReactionSelection(["👍"], [], "👍")).toBeNull()
  })
})

describe("resolveReactionFinalFocus", () => {
  it("resolves the connected initiating chip, then the stable reaction group", () => {
    const connectedChip = { isConnected: true } as HTMLButtonElement
    const disconnectedChip = { isConnected: false } as HTMLButtonElement
    const group = {} as HTMLDivElement

    expect(resolveReactionFinalFocus(connectedChip, group)).toBe(connectedChip)
    expect(resolveReactionFinalFocus(disconnectedChip, group)).toBe(group)
    expect(resolveReactionFinalFocus(null, group)).toBe(group)
  })
})

describe("restoreReactionFocus", () => {
  it("focuses the exact resolved element without choosing a tabbable child", () => {
    const focus = vi.fn()
    const group = { focus } as unknown as HTMLDivElement

    expect(restoreReactionFocus(null, group)).toBe(group)
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
  })

  it("defers tooltip name resolution until active, caps tooltip names at 10, and virtualizes large reactor lists", () => {
    dialogMocks.useReactionDetails.mockClear()
    const resolveUserName = vi.fn((userId: string) => `User ${userId}`)
    const manyUserIds = Array.from({ length: 15 }, (_, index) => `u${index + 1}`)
    const reactions = [{ emoji: "🔥", count: 25, me: false, userIds: manyUserIds }]

    const view = render(React.createElement(MessageReactions, {
      messageId: "m-many",
      authorName: "Alice",
      messagePreview: "Popular message",
      reactions,
      hoverCapable: true,
      tooltipActive: false,
      resolveUserName,
    }))
    expect(resolveUserName).not.toHaveBeenCalled()
    expect(dialogMocks.useReactionDetails).not.toHaveBeenCalled()

    view.rerender(React.createElement(MessageReactions, {
      messageId: "m-many",
      authorName: "Alice",
      messagePreview: "Popular message",
      reactions,
      hoverCapable: true,
      tooltipActive: true,
      resolveUserName,
    }))
    expect(resolveUserName).toHaveBeenCalledTimes(10)

    dialogMocks.actorsOverride = Array.from({ length: 1_000 }, (_, index) => ({
      userId: `reactor-${index}`,
      profile: {
        id: `reactor-${index}`,
        name: `Reactor ${index}`,
        discriminator: "0001",
        avatar: "R",
        avatarVersion: 0,
      },
    }))

    vi.useFakeTimers()
    try {
      const mobileView = render(React.createElement(MessageReactions, {
        messageId: "m-virtual",
        authorName: "Alice",
        messagePreview: "Crowded message",
        reactions: [{ emoji: "🎉", count: 1_000, me: false, userIds: ["reactor-0"] }],
        hoverCapable: false,
        tooltipActive: false,
      }))
      const chip = mobileView.getByTestId(tid.reactionChip("m-virtual", "🎉"))
      fireEvent.pointerDown(chip, { pointerType: "touch", clientX: 10, clientY: 10 })
      act(() => { vi.advanceTimersByTime(450) })
      const dialog = mobileView.container.querySelector('[data-mock-dialog-content]')!
      const rows = dialog.querySelectorAll("ul li")
      expect(rows.length).toBeGreaterThan(0)
      expect(rows.length).toBeLessThan(60)
      expect(dialog.textContent).toContain("Reactor 0")
    } finally {
      dialogMocks.actorsOverride = null
      vi.useRealTimers()
    }
  })

  it("shows fallback message label and loading status skeleton when preview is empty and details are loading", () => {
    vi.useFakeTimers()
    dialogMocks.isLoading = true
    try {
      const view = render(React.createElement(MessageReactions, {
        messageId: "m-empty-loading",
        authorName: "Alice",
        messagePreview: "",
        reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["user_1"] }],
        hoverCapable: false,
        tooltipActive: false,
      }))
      const chip = view.getByTestId(tid.reactionChip("m-empty-loading", "👍"))
      fireEvent.pointerDown(chip, { pointerType: "touch", clientX: 10, clientY: 10 })
      act(() => { vi.advanceTimersByTime(450) })
      const dialog = view.container.querySelector("[data-mock-dialog-content]")!
      expect(dialog.textContent).toContain("Message")
      expect(dialog.querySelector('[role="status"][aria-label="Loading reactions"]')).not.toBeNull()
    } finally {
      dialogMocks.isLoading = false
      vi.useRealTimers()
    }
  })
})
