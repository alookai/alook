import staticContractInput0 from "./composer-accessory-rail.tsx?raw"
import technostalgiaCssSource from "@/components/brand/technostalgia.css?raw"
import React from "react"
import { resolve } from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { tid } from "@/lib/community/testids"
import { fireEvent, render, type RenderResult } from "@/test/react-dom-harness"
import { ComposerAccessoryRail, MessageSelectionFooter } from "./composer-accessory-rail"

vi.mock("@/components/ui/number-ticker", () => ({
  NumberTicker: ({ value }: { value: number }) => React.createElement("mock-ticker", { value }),
}))

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => React.createElement("mock-tooltip", null, children),
  TooltipTrigger: ({
    render: trigger,
    children,
  }: {
    render: React.ReactElement
    children: React.ReactNode
  }) => React.cloneElement(trigger, {}, children),
  TooltipContent: ({ children }: { children: React.ReactNode }) => React.createElement("tooltip-content", null, children),
}))

const baseProps = {
  typingNames: [] as string[],
  scrollCount: 4 as number | undefined,
  scrollMode: "jump" as "jump" | "scroll",
  onScroll: vi.fn(),
}

describe("ComposerAccessoryRail", () => {
  beforeEach(() => vi.clearAllMocks())

  function renderRail(overrides: Partial<typeof baseProps> = {}) {
    return render(React.createElement(ComposerAccessoryRail, {
      ...baseProps,
      ...overrides,
    }))
  }

  function slotClassName(renderer: RenderResult, testId: string): string {
    const node = renderer.getByTestId(testId).closest('div[class*="col-start-"]')
    expect(node, `${testId} must have a bounded grid slot`).not.toBeNull()
    return node!.className
  }

  it.each([
    [false, false, "empty"],
    [true, false, "left-only"],
    [false, true, "centered"],
    [true, true, "centered"],
  ] as const)(
    "renders typing=%s scroll=%s as %s",
    (typing, center, layout) => {
      const renderer = renderRail({
        typingNames: typing ? ["Alice"] : [],
        scrollCount: center ? 2 : 0,
        scrollMode: "scroll",
      })
      const rails = renderer.queryAllByTestId(tid.composerAccessoryRail)
      expect(rails).toHaveLength(layout === "empty" ? 0 : 1)
      expect(renderer.queryAllByTestId(tid.scrollToPresent)).toHaveLength(center ? 1 : 0)
      expect(renderer.queryAllByTestId(tid.typingIndicator)).toHaveLength(typing ? 1 : 0)
      if (layout === "empty") return

      expect(rails[0]).toHaveAttribute("data-layout", layout)
      if (center) expect(slotClassName(renderer, tid.scrollToPresent)).toContain("col-start-2")
      if (typing) expect(slotClassName(renderer, tid.typingIndicator)).toContain("col-start-1")
    },
  )

  it("centers the scroll control without owning composer geometry", () => {
    const renderer = renderRail()
    const rail = renderer.getByTestId(tid.composerAccessoryRail)
    expect(rail).not.toHaveClass("absolute", "bottom-2", "sm:bottom-4")
    expect(rail).toHaveStyle({ height: "32px" })
    expect(rail.firstElementChild).toHaveClass("h-full", "items-center")
    const scroll = renderer.getByTestId(tid.scrollToPresent)
    expect(scroll).toHaveAttribute("aria-label", "Jump to present, 4 unread below")
    expect(scroll).toHaveTextContent(/^$/)
    expect(scroll.querySelector("mock-ticker")).toBeNull()
    fireEvent.click(scroll)
    expect(baseProps.onScroll).toHaveBeenCalledOnce()
  })

  it.each([undefined, 0])("keeps jump available without inventing a positive unread count: %s", (scrollCount) => {
    const renderer = renderRail({ scrollCount })
    const jump = renderer.getByRole("button", { name: "Jump to present", exact: true })
    expect(jump).toHaveAttribute("data-testid", tid.scrollToPresent)
    expect(renderer.getByTestId(tid.composerAccessoryRail)).toHaveAttribute("data-layout", "centered")
    expect(jump.querySelector("mock-ticker")).toBeNull()
    expect(jump).toHaveTextContent(/^$/)
    fireEvent.click(jump)
    expect(baseProps.onScroll).toHaveBeenCalledOnce()
  })

  it("does not reintroduce WS or viewport-derived width ownership", () => {
    const source = staticContractInput0
    expect(source).not.toContain("@/stores/community/ws")
    expect(source).not.toMatch(/max-w-\[calc\([^\]]*vw/)
  })

  it("renders floating scroll and Jump to my last message pills on opaque surfaces without destructive or dark:* clobbering", () => {
    const onJump = vi.fn()
    const renderer = render(React.createElement(ComposerAccessoryRail, {
      ...baseProps,
      myLastMessageDirection: "above",
      onJumpToMyLastMessage: onJump,
    }))
    for (const testId of [tid.scrollToPresent, tid.scrollToMyLastMessage]) {
      const pill = renderer.getByTestId(testId)
      expect(pill).toHaveClass("bg-popover", "shadow-(--e2)", "hover:bg-muted")
      expect(pill.className).not.toMatch(/\bdark:(?:border|bg|hover):/)
    }
    const myLast = renderer.getByTestId(tid.scrollToMyLastMessage)
    expect(myLast).toHaveAttribute("data-direction", "above")
    expect(myLast).toHaveAttribute("aria-label", "Jump to my last message")
    expect(myLast).toHaveTextContent("My last")
    expect(myLast).not.toHaveClass("border-destructive", "text-destructive")
    fireEvent.click(myLast)
    expect(onJump).toHaveBeenCalledOnce()

    renderer.rerender(React.createElement(ComposerAccessoryRail, {
      ...baseProps,
      myLastMessageDirection: "below",
      onJumpToMyLastMessage: onJump,
    }))
    expect(renderer.getByTestId(tid.scrollToMyLastMessage)).toHaveAttribute("data-direction", "below")

    renderer.rerender(React.createElement(ComposerAccessoryRail, {
      ...baseProps,
      myLastMessageDirection: null,
      onJumpToMyLastMessage: onJump,
    }))
    expect(renderer.queryByTestId(tid.scrollToMyLastMessage)).toBeNull()

    const darkTokenBlock = technostalgiaCssSource.match(
      /\.alook-tn\[data-tn-mode="dark"\],\s*\[data-tn-mode="dark"\] \.alook-tn:not\(\[data-tn-mode="light"\]\)\s*\{[^}]*\}/,
    )?.[0]
    expect(darkTokenBlock).toBeDefined()
    expect(darkTokenBlock).toContain("--control-outline-bg: var(--card)")
  })

  it("places a trailing accessory on the same horizontal row as typing (edges) and alongside Jump to my last message (centered)", () => {
    const onManage = vi.fn()
    const trailing = React.createElement(
      "button",
      {
        type: "button",
        "data-testid": tid.channelReadOnlyManagePosters,
        onClick: onManage,
      },
      "Read-only",
    )

    const edges = render(React.createElement(ComposerAccessoryRail, {
      ...baseProps,
      typingNames: ["Alice"],
      scrollCount: 0,
      scrollMode: "scroll",
      trailingAccessory: trailing,
    }))
    const edgesRail = edges.getByTestId(tid.composerAccessoryRail)
    expect(edgesRail).toHaveAttribute("data-layout", "edges")
    expect(edgesRail).not.toHaveClass("relative")
    expect(edgesRail.firstElementChild).toHaveClass("relative")
    expect(slotClassName(edges, tid.typingIndicator)).toContain("col-start-1")
    expect(slotClassName(edges, tid.channelReadOnlyManagePosters)).toContain("col-start-2")
    const inlineTrailing = edgesRail.querySelector('[data-slot="composer-accessory-trailing"]')!
    expect(inlineTrailing).not.toHaveAttribute("data-stack-when-squeezed")
    fireEvent.click(edges.getByTestId(tid.channelReadOnlyManagePosters))
    expect(onManage).toHaveBeenCalledOnce()
    edges.unmount()

    const centered = render(React.createElement(ComposerAccessoryRail, {
      ...baseProps,
      typingNames: ["Alice"],
      scrollCount: 3,
      scrollMode: "scroll",
      myLastMessageDirection: "above",
      onJumpToMyLastMessage: vi.fn(),
      trailingAccessory: trailing,
    }))
    const centeredRail = centered.getByTestId(tid.composerAccessoryRail)
    expect(centeredRail).toHaveAttribute("data-layout", "centered")
    expect(slotClassName(centered, tid.typingIndicator)).toContain("col-start-1")
    expect(slotClassName(centered, tid.scrollToPresent)).toContain("col-start-2")
    expect(slotClassName(centered, tid.channelReadOnlyManagePosters)).toContain("col-start-3")
    expect(slotClassName(centered, tid.scrollToMyLastMessage)).toContain("col-start-3")
    expect(centeredRail.querySelector('[data-slot="composer-accessory-trailing"]')).toHaveAttribute("data-stack-when-squeezed", "true")
    centered.unmount()

    const scrollErrorStacked = render(React.createElement(ComposerAccessoryRail, {
      ...baseProps,
      scrollCount: 0,
      scrollMode: "scroll",
      scrollError: true,
      trailingAccessory: trailing,
    }))
    expect(scrollErrorStacked.getByTestId(tid.composerAccessoryRail).querySelector('[data-slot="composer-accessory-trailing"]'))
      .toHaveAttribute("data-stack-when-squeezed", "true")
    scrollErrorStacked.unmount()

    const soloTrailing = render(React.createElement(ComposerAccessoryRail, {
      ...baseProps,
      scrollCount: 0,
      scrollMode: "scroll",
      trailingAccessory: trailing,
    }))
    expect(soloTrailing.getByTestId(tid.composerAccessoryRail).querySelector('[data-slot="composer-accessory-trailing"]'))
      .not.toHaveAttribute("data-stack-when-squeezed")
    soloTrailing.unmount()
  })
})

describe("MessageSelectionFooter", () => {
  it("fills the composer slot and wires cancel, copy, and share actions", () => {
    const onCancel = vi.fn()
    const onCopy = vi.fn()
    const onShare = vi.fn()
    const renderer = render(React.createElement(MessageSelectionFooter, {
      selectedCount: 12,
      onCancel,
      onCopy,
      onShare,
    }))
    const footer = renderer.container.querySelector('[data-selection="active"]')
    expect(footer).toHaveClass("absolute", "inset-0", "bg-(--app-bg)")
    const toolbar = renderer.getByTestId(tid.messageSelectionToolbar)
    expect(toolbar).toHaveClass("min-h-11", "py-1.5", "max-w-full", "dark:border-white/15", "dark:bg-popover")
    const cancel = renderer.getByRole("button", { name: "Cancel message selection" })
    const copy = renderer.getByRole("button", { name: "Copy 12 selected messages" })
    const share = renderer.getByRole("button", {
      name: "Share 12 selected messages as image",
    })
    expect(cancel).toHaveClass("w-11", "text-foreground")
    expect(copy).toBeEnabled()
    expect(share).toHaveClass("alook-btn-touch")
    expect(share).not.toHaveClass("after:-inset-y-1.5")
    fireEvent.click(cancel)
    fireEvent.click(copy)
    fireEvent.click(share)
    expect(onCancel).toHaveBeenCalledOnce()
    expect(onCopy).toHaveBeenCalledOnce()
    expect(onShare).toHaveBeenCalledOnce()

    renderer.rerender(React.createElement(MessageSelectionFooter, {
      selectedCount: 0,
      onCancel,
      onCopy,
      onShare,
    }))
    expect(renderer.getByRole("button", { name: "Copy 0 selected messages" })).toBeDisabled()
    expect(renderer.getByRole("button", { name: "Share 0 selected messages as image" })).toBeDisabled()
  })
})
