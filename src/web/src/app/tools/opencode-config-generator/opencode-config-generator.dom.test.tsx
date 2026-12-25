import { afterEach, describe, expect, it } from "vitest"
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
})
