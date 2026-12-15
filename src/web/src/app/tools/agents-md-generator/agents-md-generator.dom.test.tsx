import type { ComponentProps } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { DEFAULT_GENERATOR_CONFIG, encodeConfigToHash } from "@/lib/tools/agents-md-generator"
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
  vi.unstubAllGlobals()
})

describe("AgentsMdGeneratorPage v2", () => {
  it("exports canonical SEO metadata for /tools/agents-md-generator", () => {
    expect(metadata.title).toEqual({
      absolute: "Free AGENTS.md & CLAUDE.md Generator for AI Coding Teams",
    })
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/tools/agents-md-generator")
    expect(metadata.openGraph).toMatchObject({
      siteName: "Alook",
      url: "https://alook.ai/tools/agents-md-generator",
      type: "website",
    })
  })

  it("renders concise hero, multi-tool bundle tabs, SSR guide, and 2-level BreadcrumbList + FAQPage JSON-LD", () => {
    const { container } = render(<AgentsMdGeneratorPage />)

    const heading = screen.getByRole("heading", { level: 1 })
    expect(heading).toHaveTextContent("AGENTS.md & CLAUDE.md generator")
    expect(heading.querySelectorAll('[data-slot="hand-accent"]')).toHaveLength(1)

    const sublineWords = (container.querySelector("header.hero p:nth-of-type(2)")?.textContent ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
    expect(sublineWords.length).toBeLessThanOrEqual(20)
    expect(container.querySelector(".uppercase")).toBeNull()

    expect(screen.getByTestId("active-output-path")).toHaveTextContent("AGENTS.md")
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("# AGENTS.md — my-nextjs-app")

    // Switch between multi-tool output tabs
    fireEvent.click(screen.getByRole("tab", { name: ".cursor/rules" }))
    expect(screen.getByTestId("active-output-path")).toHaveTextContent(".cursor/rules/project.mdc")
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("alwaysApply: true")

    fireEvent.click(screen.getByRole("tab", { name: "Setup CLI" }))
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("mkdir -p .cursor/rules .github")

    for (const faq of AGENTS_MD_GENERATOR_FAQS) {
      expect(screen.getByText(faq.question)).toBeInTheDocument()
    }

    const parsed = JSON.parse(container.querySelector('script[type="application/ld+json"]')!.textContent ?? "{}") as {
      "@graph": Array<Record<string, unknown>>
    }
    expect(parsed["@graph"].map((node) => node["@type"])).toEqual(["WebApplication", "BreadcrumbList", "FAQPage"])
    expect((parsed["@graph"][1] as { itemListElement: unknown[] }).itemListElement).toHaveLength(2)
  })

  it("keeps top switcher clean, applies templates from the config dropdown, and resets cleanly", async () => {
    render(<AgentsMdGeneratorPage />)

    // Floating starter preset buttons are no longer in the top mode switcher row
    expect(screen.queryByRole("button", { name: "Next.js + Claude & Codex" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Python API Solo" })).toBeNull()

    fireEvent.click(screen.getByTestId("generator-templates-trigger"))
    const rustItem = await screen.findByRole("menuitem", { name: /Rust Workspace \/ CLI/i })
    expect(screen.getAllByRole("menuitem")).toHaveLength(8)
    fireEvent.click(rustItem)

    expect(screen.getByTestId("active-template-badge")).toHaveTextContent("Rust Workspace / CLI")
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("# AGENTS.md — sync-engine")
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("cargo test --workspace")

    fireEvent.click(screen.getByRole("button", { name: /Reset/i }))
    expect(screen.queryByTestId("active-template-badge")).toBeNull()
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("# AGENTS.md — my-nextjs-app")
  })

  it("clicks an inline Try repo example and imports its manifest client-side", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input)
        if (url === "https://api.github.com/repos/fastapi/fastapi") {
          return new Response(JSON.stringify({ full_name: "fastapi/fastapi" }), { status: 200 })
        }
        if (url.endsWith("/contents/pyproject.toml")) {
          return new Response('[project]\nname = "fastapi"\ndependencies = ["pydantic>=2"]\n[tool.pytest.ini_options]\n', { status: 200 })
        }
        return new Response("Not Found", { status: 404 })
      }),
    )

    render(<AgentsMdGeneratorPage />)
    expect(screen.getByRole("button", { name: "Auto-fill" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Upload local manifest" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "fastapi/fastapi" }))

    expect((screen.getByLabelText("Auto-fill from your repo") as HTMLInputElement).value).toBe("fastapi/fastapi")
    await waitFor(() => expect(screen.getByTestId("repo-import-summary")).toHaveTextContent("fastapi/fastapi"))
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("# AGENTS.md — fastapi")
  })

  it("imports a pasted local manifest and updates commands and summary badge", () => {
    render(<AgentsMdGeneratorPage />)

    fireEvent.click(screen.getByRole("button", { name: "Paste manifest" }))
    fireEvent.change(screen.getByLabelText("Paste local manifest"), {
      target: {
        value: JSON.stringify({
          name: "@acme/billing",
          packageManager: "pnpm@10",
          scripts: { build: "next build", test: "vitest run", lint: "oxlint" },
          dependencies: { next: "16", "drizzle-orm": "0.40" },
          devDependencies: { vitest: "5" },
        }),
      },
    })
    fireEvent.click(screen.getByRole("button", { name: "Parse pasted manifest" }))

    expect(screen.getByTestId("repo-import-summary")).toHaveTextContent("pnpm")
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("# AGENTS.md — billing")
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("`migrations/`")
  })

  it("switches to Audit Existing tab and loads samples from the expandable dropdown", async () => {
    render(<AgentsMdGeneratorPage />)
    expect(screen.getByText("Reads package.json, pyproject.toml, Cargo.toml, or go.mod to prefill stack & build/test commands. Local manifests never leave your browser.")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("tab", { name: "Audit Existing" }))
    expect(screen.queryByRole("button", { name: "Try risky sample" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Try clean sample" })).toBeNull()
    expect(Number(screen.getByTestId("audit-score").textContent)).toBeLessThan(50)
    expect(screen.getByTestId("audit-diagnostics").textContent).toContain("Secret & PII leak check")

    fireEvent.click(screen.getByTestId("audit-examples-trigger"))
    const bloatedItem = await screen.findByRole("menuitem", { name: /Bloated 180-line manual/i })
    expect(screen.getAllByRole("menuitem")).toHaveLength(5)
    fireEvent.click(bloatedItem)
    expect(screen.getByTestId("audit-grade")).toHaveTextContent("Grade C")

    fireEvent.click(screen.getByTestId("audit-examples-trigger"))
    fireEvent.click(await screen.findByRole("menuitem", { name: /Multi-agent gold standard/i }))
    expect(screen.getByTestId("audit-score")).toHaveTextContent("100")
    expect(screen.getByTestId("audit-grade")).toHaveTextContent("Grade A")
  })

  it("restores config from #cfg= hash and copies/downloads cleanly", async () => {
    const hash = encodeConfigToHash({
      ...DEFAULT_GENERATOR_CONFIG,
      projectName: "shared-from-url",
      gotchas: "Never bypass typecheck",
    })
    window.history.replaceState({}, "", `/tools/agents-md-generator${hash}`)

    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    const createObjectURL = vi.fn(() => "blob:mock-agents-md")
    const revokeObjectURL = vi.fn()
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL })
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})

    render(<AgentsMdGeneratorPage />)
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("# AGENTS.md — shared-from-url")
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("Never bypass typecheck")

    fireEvent.click(screen.getByRole("button", { name: /^Copy$/i }))
    await waitFor(() => expect(screen.getByRole("button", { name: /Copied/i })).toBeInTheDocument())

    fireEvent.click(screen.getByRole("button", { name: /^Download$/i }))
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
    expect(screen.getByRole("link", { name: /Powered by Alook AGENTS\.md Generator/i })).toHaveAttribute(
      "href",
      "https://alook.ai/tools/agents-md-generator",
    )
  })
})
