import { describe, expect, it, vi } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import { ONBOARDING_INITIALIZATION_STEPS } from "./initialize-community-onboarding"
import { OnboardingStatusDialog } from "./onboarding-status-dialog"
import { OnboardingSurface } from "./onboarding-surface"

describe("OnboardingStatusDialog", () => {
  it("renders step icons without an opaque bg-popover patch over the dialog surface", () => {
    const { container } = render(
      <OnboardingSurface>
        <OnboardingStatusDialog
          status="success"
          currentStep={ONBOARDING_INITIALIZATION_STEPS[ONBOARDING_INITIALIZATION_STEPS.length - 1]!}
          detail="Ready to chat."
          onRetry={vi.fn()}
          onContinue={vi.fn()}
        />
      </OnboardingSurface>,
    )

    const list = screen.getByRole("status", { name: "Setup progress" })
    const items = list.querySelectorAll("li")
    expect(items.length).toBeGreaterThan(1)
    for (const item of items) {
      expect(item).toHaveClass("items-start")
    }
    expect(container.querySelector(".bg-popover")).toBeNull()
    expect(list.querySelectorAll('[data-slot="separator"]')).toHaveLength(items.length - 1)
  })
})
