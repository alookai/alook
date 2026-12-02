import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { render as renderDom } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { OnboardingDmCoachmark } from "./onboarding-dm-coachmark"

describe("OnboardingDmCoachmark", () => {
  it("renders the hand-drawn ring pointing at the DM composer and dismisses on Escape", async () => {
    const owner = await createCommunityQueryOwner("user-1")
    owner.runtime.ui.actions.setOnboardingDmCoachmark({ dmId: "dm-1", botName: "Mireille" })

    const view = renderDom(
      <CommunityTestProvider client={owner.client} registry={owner.registry} userId="user-1" retainOwner>
        <div data-onboarding-target="dm-composer">
          <div data-testid={tid.channelComposerShell} style={{ width: 420, height: 56 }}>Composer</div>
        </div>
        <OnboardingDmCoachmark dmId="dm-1" />
      </CommunityTestProvider>,
    )

    const shell = screen.getByTestId(tid.channelComposerShell)
    vi.spyOn(shell, "getBoundingClientRect").mockReturnValue({
      left: 280,
      top: 620,
      width: 420,
      height: 56,
      right: 700,
      bottom: 676,
      x: 280,
      y: 620,
      toJSON: () => ({}),
    } as DOMRect)

    await act(async () => {
      window.dispatchEvent(new Event("resize"))
      await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)))
    })

    await waitFor(() => expect(screen.getByTestId(tid.onboardingDmCoachmark)).toBeInTheDocument())
    expect(screen.getByText("Chat with Mireille here!")).toBeInTheDocument()

    fireEvent.keyDown(document, { key: "Escape" })
    await waitFor(() => expect(screen.getByTestId(tid.onboardingDmCoachmark)).toHaveAttribute("data-state", "exiting"))
    view.unmount()
  })

  it("stays hidden when no coachmark is active for this DM", () => {
    render(<OnboardingDmCoachmark dmId="dm-other" />)
    expect(screen.queryByTestId(tid.onboardingDmCoachmark)).toBeNull()
  })
})
