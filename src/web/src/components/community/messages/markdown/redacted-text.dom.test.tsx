import { createElement, type PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { resetHoverTooltipWarmupForTests } from "@/hooks/use-hover-tooltip-delay"
import { RedactedBadge } from "./redacted-text"

let mockCanHover = true

vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => mockCanHover,
}))

describe("RedactedBadge", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockCanHover = true
    resetHoverTooltipWarmupForTests()
  })

  it("explains local Privacy Filters on hover and navigates to /c/me/privacy on desktop click", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const navigatePath = vi.fn()
    registry.runtime.ui.actions.registerUiHandlers({ navigatePath })
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client, registry }, children)

    const view = render(<RedactedBadge>[REDACTED_EMAIL]</RedactedBadge>, { wrapper })
    try {
      const chip = view.container.querySelector<HTMLElement>("[data-redacted]")!
      expect(chip).toHaveAttribute("aria-label", "redacted")
      expect(screen.queryByText("Hidden by Privacy Filters · Email")).toBeNull()

      fireEvent.pointerEnter(chip, { pointerType: "mouse" })
      act(() => { vi.advanceTimersByTime(360) })
      expect(screen.getByText("Hidden by Privacy Filters · Email")).toBeInTheDocument()
      expect(screen.getByText("Filtered locally before sending. Click to open Privacy Filters.")).toBeInTheDocument()

      fireEvent.click(chip)
      expect(navigatePath).toHaveBeenCalledExactlyOnceWith("/c/me/privacy")
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it("reveals explanation on first touch tap and navigates on second tap without hijacking links or spoilers", async () => {
    mockCanHover = false
    const { client, registry } = await createCommunityQueryOwner()
    const navigatePath = vi.fn()
    registry.runtime.ui.actions.registerUiHandlers({ navigatePath })
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client, registry }, children)

    const view = render(
      <div>
        <RedactedBadge>[REDACTED_API_KEY]</RedactedBadge>
        <a href="https://example.com" onClick={(e) => e.preventDefault()}>
          <RedactedBadge>[REDACTED_TOKEN]</RedactedBadge>
        </a>
      </div>,
      { wrapper },
    )
    try {
      const [standaloneChip, linkedChip] = Array.from(view.container.querySelectorAll<HTMLElement>("[data-redacted]"))
      expect(standaloneChip).toBeTruthy()
      expect(linkedChip).toBeTruthy()

      // First tap reveals tooltip without immediately navigating away.
      fireEvent.click(standaloneChip!)
      expect(navigatePath).not.toHaveBeenCalled()
      expect(screen.getByText("Hidden by Privacy Filters · API key")).toBeInTheDocument()
      expect(screen.getByText("Filtered locally before sending. Tap again to open Privacy Filters.")).toBeInTheDocument()

      // Second tap navigates to Privacy Filters.
      fireEvent.click(standaloneChip!)
      expect(navigatePath).toHaveBeenCalledExactlyOnceWith("/c/me/privacy")

      // Clicking inside a link never hijacks the link into Privacy Filters.
      navigatePath.mockClear()
      fireEvent.click(linkedChip!)
      expect(navigatePath).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })
})
