import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import type { WorkPendingInput } from "@alook/shared"
import { WorkPendingInputCard } from "./work-pending-input-card"

function approvalInput(overrides: Partial<WorkPendingInput> = {}): WorkPendingInput {
  return {
    requestId: "req_1",
    turnId: "turn_1",
    kind: "approval",
    title: "Allow running unit tests?",
    toolName: "Bash",
    target: "pnpm test",
    options: [],
    createdAt: "2026-12-12T08:00:00.000Z",
    ...overrides,
  }
}

describe("WorkPendingInputCard", () => {
  it("renders offline disabledHint, disables option buttons, and never renders a duplicate fake text composer inside the card", () => {
    const onRespond = vi.fn()
    const view = render(
      <WorkPendingInputCard
        pendingInput={approvalInput({ allowFreeText: true })}
        disabled
        disabledHint="Machine offline"
        onRespond={onRespond}
      />,
    )

    expect(view.getByText("Machine offline")).toBeInTheDocument()
    const approveBtn = view.getByTestId("work-pending-option-approve")
    const denyBtn = view.getByTestId("work-pending-option-deny")
    expect(approveBtn).toBeDisabled()
    expect(denyBtn).toBeDisabled()
    // Free-text replies route through the real bottom Composer — ZERO duplicate <input> inside the card
    expect(view.queryByTestId("work-pending-input-text")).toBeNull()
    expect(view.queryByTestId("work-pending-feedback-button")).toBeNull()
    expect(view.container.querySelector("input, textarea")).toBeNull()

    fireEvent.click(approveBtn)
    expect(onRespond).not.toHaveBeenCalled()
  })

  it("synthesizes fallback Approve/Deny and Approve plan/Reject plan options when options is empty", async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    const view = render(
      <WorkPendingInputCard
        pendingInput={approvalInput({ kind: "approval", options: [] })}
        onRespond={onRespond}
      />,
    )

    expect(view.getByTestId("work-pending-option-approve")).toHaveTextContent("Approve")
    expect(view.getByTestId("work-pending-option-deny")).toHaveTextContent("Deny")

    await act(async () => {
      fireEvent.click(view.getByTestId("work-pending-option-deny"))
    })
    expect(onRespond).toHaveBeenCalledWith({
      requestId: "req_1",
      turnId: "turn_1",
      optionId: "deny",
      approved: false,
    })
    view.unmount()

    const onPlanRespond = vi.fn().mockResolvedValue(undefined)
    const planView = render(
      <WorkPendingInputCard
        pendingInput={approvalInput({
          requestId: "req_plan_1",
          kind: "plan",
          title: "Ready to apply migration plan?",
          options: [],
        })}
        onRespond={onPlanRespond}
      />,
    )

    expect(planView.getByTestId("work-pending-option-approve")).toHaveTextContent("Approve plan")
    expect(planView.getByTestId("work-pending-option-reject")).toHaveTextContent("Reject plan")
    expect(planView.container.querySelector("input, textarea")).toBeNull()

    await act(async () => {
      fireEvent.click(planView.getByTestId("work-pending-option-approve"))
    })
    expect(onPlanRespond).toHaveBeenCalledWith({
      requestId: "req_plan_1",
      turnId: "turn_1",
      optionId: "approve",
      approved: true,
    })
  })

  it("supports multi-select toggle and option submission for questions without a duplicate text input", async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined)
    const view = render(
      <WorkPendingInputCard
        pendingInput={approvalInput({
          requestId: "req_q_1",
          kind: "question",
          title: "Which targets should run?",
          options: [
            { id: "web", label: "Web", description: "Next.js client" },
            { id: "desktop", label: "Desktop", description: "Tauri shell" },
          ],
          allowFreeText: true,
        })}
        onRespond={onRespond}
      />,
    )

    expect(view.container.querySelector("input, textarea")).toBeNull()
    const webOpt = view.getByTestId("work-pending-option-web")
    const desktopOpt = view.getByTestId("work-pending-option-desktop")
    const submitBtn = view.getByTestId("work-pending-submit-button")
    expect(submitBtn).toBeDisabled()

    fireEvent.click(webOpt)
    expect(webOpt).toHaveAttribute("aria-pressed", "true")
    expect(submitBtn).not.toBeDisabled()

    fireEvent.click(webOpt)
    expect(webOpt).toHaveAttribute("aria-pressed", "false")
    expect(submitBtn).toBeDisabled()

    fireEvent.click(webOpt)
    fireEvent.click(desktopOpt)
    await act(async () => {
      fireEvent.click(submitBtn)
    })
    expect(onRespond).toHaveBeenCalledWith({
      requestId: "req_q_1",
      turnId: "turn_1",
      optionId: "web",
      text: "Web\nDesktop",
    })
  })

  it("enforces >=44px mobile touch targets on option buttons", () => {
    const view = render(
      <WorkPendingInputCard
        pendingInput={approvalInput({ kind: "approval", allowFreeText: true, options: [] })}
        onRespond={vi.fn()}
      />,
    )
    expect(view.getByTestId("work-pending-option-approve").className).toContain("min-h-11")
    expect(view.getByTestId("work-pending-option-deny").className).toContain("min-h-11")
  })

  it("applies GPU entrance animation class and remounts the card cleanly when pendingInput.requestId changes", () => {
    const onRespond = vi.fn()
    const view = render(
      <WorkPendingInputCard
        pendingInput={approvalInput({ requestId: "req_a", title: "First approval" })}
        onRespond={onRespond}
      />,
    )
    const firstCard = view.getByTestId("work-pending-input-card")
    expect(firstCard.classList.contains("alook-work-card-enter")).toBe(true)

    view.rerender(
      <WorkPendingInputCard
        pendingInput={approvalInput({ requestId: "req_b", title: "Second approval" })}
        onRespond={onRespond}
      />,
    )
    const secondCard = view.getByTestId("work-pending-input-card")
    expect(secondCard.classList.contains("alook-work-card-enter")).toBe(true)
    expect(secondCard).not.toBe(firstCard)
  })
})
