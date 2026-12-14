import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { OnboardingSelectDialog } from "./onboarding-select-dialog"
import { OnboardingSurface } from "./onboarding-surface"

describe("agent selection", () => {
  it("advances directly from a selected option without a Continue button", () => {
    const submit = vi.fn()
    render(<OnboardingSurface><OnboardingSelectDialog open onOpenChange={() => {}} title="Choose an agent" options={[{ value: "codex", label: "Codex" }]} value="" onValueChange={() => {}} advanceOnSelect submitLabel="Continue" onSubmit={submit} /></OnboardingSurface>)
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull()
    fireEvent.click(screen.getByRole("radio", { name: "Codex" }))
    expect(submit).toHaveBeenCalledExactlyOnceWith("codex")
  })
  it("keeps explicit submission for later choices", () => {
    const submit = vi.fn()
    render(<OnboardingSurface><OnboardingSelectDialog open onOpenChange={() => {}} title="Your role" options={[{ value: "work", label: "Work" }]} value="work" onValueChange={() => {}} submitLabel="Finish setup" onSubmit={submit} /></OnboardingSurface>)
    fireEvent.click(screen.getByRole("button", { name: "Finish setup" }))
    expect(submit).toHaveBeenCalledExactlyOnceWith("work")
  })
  it("folds advanced options behind More AI agents until expanded", () => {
    const submit = vi.fn()
    render(
      <OnboardingSurface>
        <OnboardingSelectDialog
          open
          onOpenChange={() => {}}
          title="Choose an AI agent"
          options={[
            { value: "claude", label: "Claude Code", description: "Anthropic's terminal agent" },
            { value: "agy", label: "Antigravity CLI", description: "Google's agent CLI" },
            { value: "codex-cli", label: "Codex CLI", description: "OpenAI's terminal CLI", advanced: true },
          ]}
          value=""
          onValueChange={() => {}}
          advanceOnSelect
          submitLabel="Continue"
          onSubmit={submit}
        />
      </OnboardingSurface>,
    )
    const claudeRadio = screen.getByRole("radio", { name: /Claude Code/ })
    const claudeTitle = screen.getByText("Claude Code")
    expect(claudeRadio.compareDocumentPosition(claudeTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(claudeRadio.closest("label")).toHaveClass("stagger-fade")
    expect(screen.getByRole("radio", { name: /Antigravity CLI/ })).toBeInTheDocument()
    expect(screen.queryByRole("radio", { name: /Codex CLI/ })).not.toBeInTheDocument()

    const toggle = screen.getByRole("button", { name: "More AI agents (1)" })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    const codexCliRadio = screen.getByRole("radio", { name: /Codex CLI/ })
    const codexCliTitle = screen.getByText("Codex CLI")
    expect(codexCliRadio.compareDocumentPosition(codexCliTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(codexCliRadio.closest("label")).toHaveClass("stagger-fade")
    fireEvent.click(codexCliRadio)
    expect(submit).toHaveBeenCalledExactlyOnceWith("codex-cli")
  })
})
