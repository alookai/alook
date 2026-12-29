import { afterEach, describe, expect, it, vi } from "vitest"
import {
  expectClosedAdvancedDetails,
  expectEmbedModeHiddenChrome,
  expectSingleRowTablists,
  expectToolJsonLd,
  resetToolDomTestState,
} from "@/test/tool-dom-test-helpers"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { OPENCODE_FAQS } from "@/lib/tools/opencode-config-guide"
import OpenCodeConfigGeneratorPage, { metadata } from "./page"

afterEach(resetToolDomTestState)

describe("OpenCodeConfigGeneratorPage", () => {
  it("exports exact TDH metadata and clean self-URL canonical", () => {
    expect(metadata.title).toEqual({ absolute: "OpenCode opencode.json Config Builder & Linter — Alook" })
    expect(String(metadata.description).length).toBe(156)
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/tools/opencode-config-generator")
  })

  it("renders stamp, single-row tablists, OS paths, JSON/JSONC toggle, Lint & Auto-Fix, Global+Project Merge, 6 FAQs, and 3 JSON-LD schemas", () => {
    const { container } = render(<OpenCodeConfigGeneratorPage />)

    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1)
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("OpenCode opencode.json config builder & linter")
    expect(container.querySelector('[data-slot="tool-local-free-stamp"]')).toHaveTextContent("100% LOCAL & FREE")
    expect(container.querySelector(".uppercase")).toBeNull()

    const fullText = container.textContent ?? ""
    expect(fullText).not.toMatch(/Tier\s*[012]|Paul Graham|decision cards|Alook Pages|~\$/i)

    expectSingleRowTablists()
    expectClosedAdvancedDetails(container)

    fireEvent.click(screen.getByRole("tab", { name: "Windows" }))
    expect(screen.getByTestId("opencode-output-path")).toHaveTextContent("%USERPROFILE%\\.config\\opencode\\opencode.json")

    fireEvent.click(screen.getByRole("tab", { name: "opencode.jsonc" }))
    expect(screen.getByTestId("opencode-output-path")).toHaveTextContent("%USERPROFILE%\\.config\\opencode\\opencode.jsonc")
    expect(screen.getByTestId("opencode-output-preview").textContent).toContain("// OpenCode configuration")

    fireEvent.click(screen.getByRole("tab", { name: "Lint & JSONC" }))
    expect(screen.getByTestId("opencode-strict-json-preview").textContent).toContain("https://openrouter.ai/api/v1")
    fireEvent.click(screen.getByTestId("opencode-autofix-btn"))
    const fixedText = screen.getByTestId("opencode-strict-json-preview").textContent ?? ""
    expect(fixedText).toContain('"disabled": false')
    expect(fixedText).toContain('"$schema": "https://opencode.ai/config.json"')
    expect(fixedText).not.toContain("sk-proj-")

    fireEvent.click(screen.getByRole("tab", { name: "Merge" }))
    expect(screen.getByTestId("opencode-merge-provenance").querySelectorAll("li").length).toBeGreaterThanOrEqual(4)
    expect(screen.getByTestId("opencode-merge-preview").textContent).toContain('"openai/gpt-5.2-codex"')

    for (const faq of OPENCODE_FAQS) expect(screen.getByText(faq.question)).toBeInTheDocument()
    const windowsPathCode = Array.from(container.querySelectorAll("code")).find(
      (node) => node.textContent === "%USERPROFILE%\\.config\\opencode\\opencode.json",
    )
    expect(windowsPathCode).toBeDefined()
    const editorialWrapper = windowsPathCode?.closest("div")
    expect(editorialWrapper).toHaveClass("wrap-anywhere", "[&_code]:wrap-anywhere")
    const footnote = container.querySelector("#opencode-locations-heading")?.closest("section")?.querySelector("p.mt-4")
    expect(footnote).toHaveClass("wrap-anywhere", "[&_code]:wrap-anywhere")
    const exploreRow = screen.getByText(/Explore more tools/i).parentElement
    expect(exploreRow?.textContent).not.toContain("·")

    expectToolJsonLd(container, { faqQuestions: OPENCODE_FAQS })
  })

  it("shows a soft /download hook after copying output and hides it in ?embed=1 mode", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async () => {} },
      configurable: true,
    })
    const { unmount } = render(<OpenCodeConfigGeneratorPage />)
    expect(screen.queryByTestId("tool-copy-download-hook")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: /^Copy$/ }))
    const hook = await waitFor(() => screen.getByTestId("tool-copy-download-hook"))
    expect(hook.querySelector('a[href="/download"]')).not.toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(screen.queryByTestId("tool-copy-download-hook")).toBeNull()
    unmount()

    window.history.replaceState({}, "", "/tools/opencode-config-generator?embed=1")
    render(<OpenCodeConfigGeneratorPage />)
    fireEvent.click(screen.getByRole("button", { name: /^Copy$/ }))
    await waitFor(() => expect(screen.getByRole("button", { name: /Copied/ })).toBeInTheDocument())
    expect(screen.queryByTestId("tool-copy-download-hook")).toBeNull()
  })

  it("hides site chrome and CTA in ?embed=1 mode while showing attribution link", () => {
    window.history.replaceState({}, "", "/tools/opencode-config-generator?embed=1")
    const { container } = render(<OpenCodeConfigGeneratorPage />)
    expectEmbedModeHiddenChrome(container, {
      hiddenText: /Use OpenCode in Alook/i,
      attributionName: /Powered by Alook OpenCode Config Builder/i,
      attributionHref: "https://alook.ai/tools/opencode-config-generator",
    })
  })

  it("supports preset reset, model check, MCP toggles, JSONC conversion, copy, and merge reset", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })

    render(<OpenCodeConfigGeneratorPage />)

    // Preset switch + reset & missing provider/ badge
    fireEvent.click(screen.getByRole("button", { name: "Team Safe Repo" }))
    fireEvent.click(screen.getByRole("button", { name: /Reset/i }))
    fireEvent.change(screen.getByLabelText("Model (provider/model-id)"), { target: { value: "sonnet-4" } })
    expect(screen.getByText("Missing provider/")).toBeInTheDocument()

    // MCP server enable toggle, removal, and auto-update switch
    const enableSwitches = screen.getAllByRole("switch", { name: /^Enable .* MCP server$/i })
    fireEvent.click(enableSwitches[0])
    const removeButtons = screen.getAllByRole("button", { name: /^Remove .* MCP server$/i })
    const initialMcpCount = removeButtons.length
    fireEvent.click(removeButtons[0])
    expect(screen.queryAllByRole("button", { name: /^Remove .* MCP server$/i })).toHaveLength(initialMcpCount - 1)
    fireEvent.click(screen.getByRole("switch", { name: "Auto-update OpenCode" }))

    // Lint & JSONC: copy strict JSON, convert JSONC -> strict JSON, use builder config, edit & clear
    fireEvent.click(screen.getByRole("tab", { name: "Lint & JSONC" }))
    fireEvent.click(screen.getByRole("button", { name: "Copy JSON" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument())
    fireEvent.click(screen.getByTestId("opencode-convert-json-btn"))
    await waitFor(() => expect(screen.getByText("Converted")).toBeInTheDocument())
    fireEvent.click(screen.getByRole("button", { name: "Use builder config" }))
    const lintInput = screen.getByLabelText("Existing opencode.json / .jsonc") as HTMLTextAreaElement
    expect(lintInput.value).toContain("sonnet-4")
    fireEvent.change(lintInput, { target: { value: '{"model": "openai/gpt-5"}' } })
    expect(lintInput.value).toContain("gpt-5")
    fireEvent.click(screen.getByRole("button", { name: /^Clear$/i }))
    expect(lintInput.value).toBe("")

    // Merge tab: edit global textarea and click Reset sample
    fireEvent.click(screen.getByRole("tab", { name: "Merge" }))
    const globalTextarea = screen.getByLabelText(/1\. Global/i) as HTMLTextAreaElement
    const originalGlobal = globalTextarea.value
    fireEvent.change(globalTextarea, { target: { value: '{"model": "anthropic/claude-opus-4"}' } })
    expect(globalTextarea.value).toContain("claude-opus-4")
    fireEvent.click(screen.getByRole("button", { name: "Reset sample" }))
    expect(globalTextarea.value).toBe(originalGlobal)
  })
})
