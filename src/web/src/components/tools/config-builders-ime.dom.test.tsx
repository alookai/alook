import { describe, expect, it } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import { ClaudeGuardrailsWorkbench } from "./claude-guardrails-builder-tool"
import { OpenCodeConfigBuilderWorkbench } from "./opencode-config-builder-tool"

describe("Public config builder tools IME Enter guard", () => {
  it("guards Claude guardrails rule input Enter during IME composition and adds on clean Enter", () => {
    const view = render(<ClaudeGuardrailsWorkbench />)
    fireEvent.click(view.getByText("Customize rules & defaultMode"))
    const input = view.getByLabelText("Add deny rule") as HTMLInputElement

    fireEvent.change(input, { target: { value: "Bash(rm -rf *)" } })
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
    expect(input.value).toBe("Bash(rm -rf *)")

    fireEvent.keyDown(input, { key: "Enter" })
    expect(input.value).toBe("")
    expect(view.getByText("Bash(rm -rf *)")).toBeTruthy()
    view.unmount()
  })

  it("guards OpenCode MCP target input Enter during IME composition and adds on clean Enter", () => {
    const view = render(<OpenCodeConfigBuilderWorkbench />)
    fireEvent.click(view.getByText("Customize providers, agents & MCP"))
    const idInput = view.getByLabelText("New MCP server ID") as HTMLInputElement
    const targetInput = view.getByLabelText("MCP command or URL") as HTMLInputElement

    fireEvent.change(idInput, { target: { value: "docs" } })
    fireEvent.change(targetInput, { target: { value: "npx -y @docs/mcp" } })
    fireEvent.keyDown(targetInput, { key: "Enter", keyCode: 229 })
    expect(targetInput.value).toBe("npx -y @docs/mcp")

    fireEvent.keyDown(targetInput, { key: "Enter" })
    expect(targetInput.value).toBe("")
    expect(view.getByText("docs")).toBeTruthy()
    view.unmount()
  })
})
