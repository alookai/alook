import type { ComponentProps } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { AGENTS_MD_GENERATOR_FAQS } from "@/lib/tools/agents-md-guide"
import AgentsMdGeneratorPage, { metadata } from "./page"

vi.mock("@/components/tools/agents-md-generator.module.css", () => ({
  default: new Proxy({}, { get: (_target, key) => String(key) }),
}))
vi.mock("@/components/home/public-site-header", () => ({
  PublicSiteHeader: ({ currentPath }: { currentPath: string }) => (
    <header data-testid="mock-public-header" data-path={currentPath} />
  ),
}))
vi.mock("@/components/home/landing-footer", () => ({
  LandingFooter: () => <footer data-testid="mock-landing-footer" />,
}))
vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: ComponentProps<"a">) => (
    <a href={typeof href === "string" ? href : String(href)} {...props}>
      {children}
    </a>
  ),
}))

afterEach(() => {
  window.history.replaceState({}, "", "/")
  vi.restoreAllMocks()
})

describe("AgentsMdGeneratorPage", () => {
  it("exports canonical SEO metadata for /tools/agents-md-generator", () => {
    expect(metadata.title).toEqual({
      absolute: "Free AGENTS.md & CLAUDE.md Generator for AI Coding Teams",
    })
    expect(metadata.description).toContain("AGENTS.md")
    expect(metadata.description).toContain("CLAUDE.md")
    expect(metadata.alternates?.canonical).toBe(
      "https://alook.ai/tools/agents-md-generator",
    )
    expect(metadata.openGraph).toMatchObject({
      siteName: "Alook",
      url: "https://alook.ai/tools/agents-md-generator",
      type: "website",
    })
  })

  it("renders concise hero, interactive workbench, SSR guide, and 1:1 synced JSON-LD", () => {
    const { container } = render(<AgentsMdGeneratorPage />)

    const heading = screen.getByRole("heading", { level: 1 })
    expect(heading).toHaveTextContent("AGENTS.md & CLAUDE.md generator")
    expect(heading.querySelectorAll('[data-slot="hand-accent"]')).toHaveLength(1)
    expect(heading.querySelector('[data-slot="hand-accent"]')?.textContent).toBe("generator")

    const sublineWords = (container.querySelector("header.hero p:nth-of-type(2)")?.textContent ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
    expect(sublineWords.length).toBeLessThanOrEqual(20)
    expect(container.querySelector(".uppercase")).toBeNull()

    expect(screen.getByTestId("mock-public-header")).toHaveAttribute(
      "data-path",
      "/tools/agents-md-generator",
    )
    expect(screen.getByTestId("mock-landing-footer")).toBeInTheDocument()

    const preview = screen.getByTestId("agents-md-preview")
    expect(preview.textContent).toContain("# AGENTS.md — my-nextjs-app")
    expect(preview.textContent).toContain("shared team channel")

    for (const faq of AGENTS_MD_GENERATOR_FAQS) {
      expect(screen.getByText(faq.question)).toBeInTheDocument()
    }

    const script = container.querySelector('script[type="application/ld+json"]')
    expect(script).not.toBeNull()
    const parsed = JSON.parse(script!.textContent ?? "{}") as {
      "@graph": Array<Record<string, unknown>>
    }
    expect(parsed["@graph"].map((node) => node["@type"])).toEqual([
      "WebApplication",
      "BreadcrumbList",
      "FAQPage",
    ])
    expect(parsed["@graph"][0]).toMatchObject({
      isAccessibleForFree: true,
      applicationCategory: "DeveloperApplication",
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    })
    const faqNode = parsed["@graph"][2] as {
      mainEntity: Array<{ name: string; acceptedAnswer: { text: string } }>
    }
    expect(faqNode.mainEntity).toHaveLength(6)
    expect(faqNode.mainEntity.map((item) => item.name)).toEqual(
      AGENTS_MD_GENERATOR_FAQS.map((item) => item.question),
    )
  })

  it("updates generated markdown live when switching presets, stacks, inputs, and formats", () => {
    render(<AgentsMdGeneratorPage />)

    fireEvent.click(screen.getByRole("button", { name: "Python API Solo" }))
    const preview = screen.getByTestId("agents-md-preview")
    expect(preview.textContent).toContain("# CLAUDE.md — orders-api")
    expect(preview.textContent).toContain("uv run pytest")

    fireEvent.click(screen.getByRole("button", { name: "Rust" }))
    expect(preview.textContent).toContain("# CLAUDE.md — sync-engine")
    expect(preview.textContent).toContain("cargo test --workspace")

    const projectInput = screen.getByLabelText("Project name")
    fireEvent.change(projectInput, { target: { value: "ledger-core" } })
    expect(preview.textContent).toContain("# CLAUDE.md — ledger-core")

    fireEvent.click(screen.getByRole("tab", { name: "Both (bridge)" }))
    expect(preview.textContent).toContain("# AGENTS.md — ledger-core")
    expect(preview.textContent).toContain("@AGENTS.md")

    fireEvent.click(screen.getByRole("button", { name: /Reset/i }))
    expect(preview.textContent).toContain("# AGENTS.md — my-nextjs-app")
  })

  it("copies markdown and triggers .md Blob download", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })

    const createObjectURL = vi.fn(() => "blob:mock-agents-md")
    const revokeObjectURL = vi.fn()
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL })
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {})

    render(<AgentsMdGeneratorPage />)

    fireEvent.click(screen.getByRole("button", { name: /Copy Markdown/i }))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1)
      expect(screen.getByRole("button", { name: /Copied/i })).toBeInTheDocument()
    })
    expect(writeText.mock.calls[0]?.[0]).toContain("# AGENTS.md — my-nextjs-app")

    fireEvent.click(screen.getByRole("button", { name: /Download \.md/i }))
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(clickSpy).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-agents-md")
  })

  it("hides site chrome and guide in ?embed=1 mode and displays attribution footer", () => {
    window.history.replaceState({}, "", "/tools/agents-md-generator?embed=1")
    const { container } = render(<AgentsMdGeneratorPage />)

    expect(container.querySelector('[data-embed-mode="true"]')).not.toBeNull()
    expect(screen.queryByTestId("mock-public-header")).toBeNull()
    expect(screen.queryByTestId("mock-landing-footer")).toBeNull()
    expect(
      screen.queryByRole("heading", {
        name: /AGENTS\.md vs CLAUDE\.md: which file should live in your repo\?/i,
      }),
    ).toBeNull()
    expect(screen.getByTestId("agents-md-preview")).toBeInTheDocument()
    expect(
      screen.getByRole("link", { name: /Powered by Alook AGENTS\.md Generator/i }),
    ).toHaveAttribute("href", "https://alook.ai/tools/agents-md-generator")
  })
})
