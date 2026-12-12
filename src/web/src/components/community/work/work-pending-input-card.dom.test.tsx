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
  it("renders offline disabledHint and disables option buttons and free-text submission", async () => {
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
    const input = view.getByTestId("work-pending-input-text") as HTMLInputElement
    expect(approveBtn).toBeDisabled()
    expect(denyBtn).toBeDisabled()
    expect(input).toBeDisabled()

    fireEvent.click(approveBtn)
    fireEvent.change(input, { target: { value: "Wait for reconnect" } })
    fireEvent.keyDown(input, { key: "Enter" })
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

    // Pressing Enter in plan feedback input submits approved: false with text
    const feedbackInput = planView.getByTestId("work-pending-input-text")
    fireEvent.change(feedbackInput, { target: { value: "Keep existing route names" } })
    await act(async () => {
      fireEvent.keyDown(feedbackInput, { key: "Enter" })
    })
    expect(onPlanRespond).toHaveBeenCalledWith({
      requestId: "req_plan_1",
      turnId: "turn_1",
      approved: false,
      text: "Keep existing route names",
    })
  })

  it("supports multi-select toggle, deselect, and Enter free-text submission for questions", async () => {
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

    const webOpt = view.getByTestId("work-pending-option-web")
    const submitBtn = view.getByTestId("work-pending-submit-button")
    expect(submitBtn).toBeDisabled()

    // Select then deselect option -> submit button disables again
    fireEvent.click(webOpt)
    expect(webOpt).toHaveAttribute("aria-pressed", "true")
    expect(submitBtn).not.toBeDisabled()

    fireEvent.click(webOpt)
    expect(webOpt).toHaveAttribute("aria-pressed", "false")
    expect(submitBtn).toBeDisabled()

    // Re-select + type custom answer + press Enter submits combined answer
    fireEvent.click(webOpt)
    const input = view.getByTestId("work-pending-input-text")
    fireEvent.change(input, { target: { value: "Include mobile check" } })
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" })
    })
    expect(onRespond).toHaveBeenCalledWith({
      requestId: "req_q_1",
      turnId: "turn_1",
      optionId: "web",
      text: "Web\nInclude mobile check",
    })
  })
})
