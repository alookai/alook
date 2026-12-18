import type { ComponentProps } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { OPENCODE_FAQS } from "@/lib/tools/opencode-config-guide"
import OpenCodeConfigGeneratorPage, { metadata } from "./page"

vi.mock("@/components/home/public-site-header", () => ({
  PublicSiteHeader: ({ currentPath }: { currentPath: string }) => (
    <header data-testid="mock-public-header" data-path={currentPath} />
  ),
}))
vi.mock("@/components/home/landing-footer", () => ({
  LandingFooter: () => <footer data-testid="mock-landing-footer" />,
}))
vi.mock("next/link", () => ({
  default: ({ href, children, prefetch: _prefetch, ...props }: ComponentProps<"a"> & { prefetch?: boolean }) => (
    <a href={typeof href === "string" ? href : String(href)} {...props}>{children}</a>
  ),
}))

afterEach(() => {
  window.history.replaceState({}, "", "/")
  vi.restoreAllMocks()
})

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

    for (const tablist of screen.getAllByRole("tablist")) {
      expect(tablist).toHaveClass("flex-nowrap", "overflow-x-auto", "scrollbar-none")
      expect(tablist).not.toHaveClass("flex-wrap")
    }

    const advancedDetails = container.querySelector("details")
    expect(advancedDetails).not.toBeNull()
    expect(advancedDetails?.hasAttribute("open")).toBe(false)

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

    const parsed = JSON.parse(container.querySelector('script[type="application/ld+json"]')!.textContent ?? "{}") as {
      "@graph": Array<Record<string, unknown>>
    }
    expect(parsed["@graph"].map((n) => n["@type"])).toEqual(["WebApplication", "BreadcrumbList", "FAQPage"])
    const faqEntities = (parsed["@graph"][2] as { mainEntity: Array<{ name: string }> }).mainEntity
    expect(faqEntities.map((q) => q.name)).toEqual(OPENCODE_FAQS.map((f) => f.question))
  })

  it("hides site chrome and CTA in ?embed=1 mode while showing attribution link", () => {
    window.history.replaceState({}, "", "/tools/opencode-config-generator?embed=1")
    const { container } = render(<OpenCodeConfigGeneratorPage />)
    expect(container.querySelector('[data-embed-mode="true"]')).not.toBeNull()
    expect(screen.queryByTestId("mock-public-header")).toBeNull()
    expect(screen.queryByTestId("mock-landing-footer")).toBeNull()
    expect(screen.queryByText(/Use OpenCode in Alook/i)).toBeNull()
    expect(screen.getByRole("link", { name: /Powered by Alook OpenCode Config Builder/i })).toHaveAttribute(
      "href",
      "https://alook.ai/tools/opencode-config-generator",
    )
  })
})
