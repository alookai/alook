import { afterEach, describe, expect, it } from "vitest"
import {
  expectClosedAdvancedDetails,
  expectEmbedModeHiddenChrome,
  expectResponsiveComparisonRows,
  expectSingleRowTablists,
  expectToolJsonLd,
  resetToolDomTestState,
} from "@/test/tool-dom-test-helpers"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { SKILL_MD_FAQS } from "@/lib/tools/skill-md-guide"
import SkillMdGeneratorPage, { metadata } from "./page"

afterEach(resetToolDomTestState)

describe("SkillMdGeneratorPage", () => {
  it("exports canonical SEO metadata for /tools/skill-md-generator", () => {
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/tools/skill-md-generator")
    expect(String(metadata.description).length).toBeLessThanOrEqual(155)
  })

  it("renders hero stamp, templates, output tabs, Validate & Lint auto-fix, 6 FAQs, and 3-level BreadcrumbList JSON-LD", async () => {
    const { container } = render(<SkillMdGeneratorPage />)

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("SKILL.md generator")
    expect(container.querySelector('[data-slot="tool-local-free-stamp"]')).toHaveTextContent("100% LOCAL & FREE")
    expect(container.querySelector(".uppercase")).toBeNull()

    expect(screen.getByTestId("skill-output-path")).toHaveTextContent(".claude/skills/code-review-gate/SKILL.md")
    expect(screen.getByTestId("skill-output-preview").textContent).toContain("name: code-review-gate")

    expectSingleRowTablists()
    expectClosedAdvancedDetails(container)
    expectResponsiveComparisonRows(container, 4)

    expect(screen.getByTestId("skill-templates-trigger").querySelectorAll("button")).toHaveLength(6)
    fireEvent.click(screen.getByRole("button", { name: /Release & Deploy Checklist/i }))
    expect(screen.getByTestId("skill-output-path")).toHaveTextContent(".claude/skills/release-deploy-checklist/SKILL.md")

    fireEvent.click(screen.getByRole("tab", { name: "Tree" }))
    expect(screen.getByTestId("skill-output-preview").textContent).toContain("├── references/")

    fireEvent.click(screen.getByRole("tab", { name: "Install CLI" }))
    expect(screen.getByTestId("skill-output-preview").textContent).toContain("mkdir -p .claude/skills/release-deploy-checklist")

    // Switch to Validate & Lint and test 1-click Auto-Fix
    fireEvent.click(screen.getByRole("tab", { name: "Validate & Lint" }))
    expect(screen.getByTestId("audit-grade")).toHaveTextContent("Grade F")
    fireEvent.click(screen.getByTestId("skill-autofix-btn"))
    await waitFor(() => expect(screen.queryByTestId("skill-autofix-btn")).toBeNull())

    for (const faq of SKILL_MD_FAQS) expect(screen.getByText(faq.question)).toBeInTheDocument()

    expectToolJsonLd(container, { breadcrumbLength: 3 })
  })

  it("shows a soft /download hook after copying output and hides it on dismiss or ?embed=1", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async () => {} },
      configurable: true,
    })
    const { unmount } = render(<SkillMdGeneratorPage />)
    expect(screen.queryByTestId("tool-copy-download-hook")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: /^Copy$/ }))
    const hook = await waitFor(() => screen.getByTestId("tool-copy-download-hook"))
    expect(hook.querySelector('a[href="/download"]')).not.toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(screen.queryByTestId("tool-copy-download-hook")).toBeNull()
    unmount()

    window.history.replaceState({}, "", "/tools/skill-md-generator?embed=1")
    render(<SkillMdGeneratorPage />)
    fireEvent.click(screen.getByRole("button", { name: /^Copy$/ }))
    await waitFor(() => expect(screen.getByRole("button", { name: /Copied/ })).toBeInTheDocument())
    expect(screen.queryByTestId("tool-copy-download-hook")).toBeNull()
  })

  it("hides site chrome and guide in ?embed=1 mode", () => {
    window.history.replaceState({}, "", "/tools/skill-md-generator?embed=1")
    const { container } = render(<SkillMdGeneratorPage />)
    expectEmbedModeHiddenChrome(container)
  })

  it("supports template reset, invalid name/long description validation, advanced inputs, and lint controls", async () => {
    render(<SkillMdGeneratorPage />)

    // Switch template then reset back to default
    fireEvent.click(screen.getByRole("button", { name: /Release & Deploy Checklist/i }))
    fireEvent.click(screen.getByRole("button", { name: /Reset/i }))
    expect(screen.getByTestId("skill-output-path")).toHaveTextContent(".claude/skills/code-review-gate/SKILL.md")

    // Invalid skill name + over-budget description trigger validation badges
    fireEvent.change(screen.getByLabelText(/name/i), { target: { value: "Invalid Name!" } })
    expect(screen.getByTestId("skill-name-status")).toHaveTextContent("Use lowercase-kebab")
    fireEvent.change(screen.getByLabelText(/description/i), { target: { value: "x".repeat(260) } })

    // Advanced trigger rules, workflow steps, and optional directory checkboxes
    fireEvent.change(screen.getByLabelText("When to trigger"), {
      target: { value: "User asks for PR review" },
    })
    fireEvent.change(screen.getByLabelText("When NOT to trigger"), {
      target: { value: "Simple typo edits" },
    })
    fireEvent.change(screen.getByLabelText("Workflow steps (one per line)"), {
      target: { value: "Run tests first" },
    })
    fireEvent.click(screen.getByRole("checkbox", { name: /references\//i }))
    fireEvent.click(screen.getByRole("checkbox", { name: /scripts\//i }))

    const preview = screen.getByTestId("skill-output-preview").textContent ?? ""
    expect(preview).toContain("User asks for PR review")
    expect(preview).toContain("Simple typo edits")
    expect(preview).toContain("Run tests first")

    // Validate & Lint tab: load example, edit input, clear input
    fireEvent.click(screen.getByRole("tab", { name: "Validate & Lint" }))
    fireEvent.click(screen.getByTestId("skill-lint-examples-trigger"))
    const examples = await screen.findAllByRole("menuitem")
    fireEvent.click(examples[examples.length - 1])
    const lintInput = screen.getByLabelText("Frontmatter + instructions") as HTMLTextAreaElement
    fireEvent.change(lintInput, { target: { value: "---\nname: demo-skill\n---\n" } })
    expect(lintInput.value).toContain("demo-skill")
    fireEvent.click(screen.getByRole("button", { name: /^Clear$/i }))
    expect(lintInput.value).toBe("")
  })
})
