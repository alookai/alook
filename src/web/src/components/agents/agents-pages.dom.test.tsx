import type { ComponentProps } from "react"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import { AGENT_RUNTIME_PAGES, getAgentDetailFaqs, getAgentRuntimePage } from "@/lib/agents"
import { AgentDetailView } from "./agent-detail-view"
import { AgentsHubView } from "./agents-hub-view"

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
})

vi.mock("next/link", () => ({
  default: ({ href, children, prefetch: _prefetch, ...props }: ComponentProps<"a"> & { prefetch?: boolean }) => (
    <a href={typeof href === "string" ? href : String(href)} {...props}>{children}</a>
  ),
}))
vi.mock("next/image", () => ({
  default: ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} />,
}))
vi.mock("@/lib/analytics", () => ({
  trackLandingCtaClicked: vi.fn(),
  trackGithubOutboundClicked: vi.fn(),
}))

describe("Agents marketing pages", () => {
  it("renders all verified local runtimes on /agents with JSON-LD", () => {
    const { container } = render(<AgentsHubView />)
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/Bring your local agents into one room/i)
    expect(container.textContent).not.toMatch(/no credit card needed/i)
    const hubSublineWords = (container.querySelector("section p:nth-of-type(2)")?.textContent ?? "").trim().split(/\s+/).filter(Boolean)
    expect(hubSublineWords.length).toBeLessThanOrEqual(20)
    for (const agent of AGENT_RUNTIME_PAGES) {
      const link = container.querySelector(`a[href="/agents/${agent.slug}"]`)
      expect(link).not.toBeNull()
      expect(link).toHaveClass("stagger-enter")
    }
    const stepsSection = container.querySelector('section[aria-labelledby="agents-steps-heading"]')
    expect(stepsSection?.querySelectorAll('[data-slot="card"].stagger-enter')).toHaveLength(3)
    const schema = container.querySelector('script[type="application/ld+json"]')?.textContent ?? ""
    expect(schema).toContain('"CollectionPage"')
    expect(schema).toContain('"FAQPage"')
    expect(schema).toContain('"BreadcrumbList"')
  })

  it("renders runtime capabilities, setup steps, related tutorials/comparisons, and FAQ on /agents/[slug]", () => {
    const agent = getAgentRuntimePage("claude-code")!
    const { container } = render(<AgentDetailView agent={agent} />)

    const heading = screen.getByRole("heading", { level: 1 })
    expect(heading.textContent?.replace(/\s+/g, " ").trim()).toBe("Bring Claude Code into team chat")
    expect(heading.querySelector('[data-slot="hand-accent"]')?.textContent?.replace(/\s+/g, " ")).toBe("Claude Code")
    expect(screen.getByRole("heading", { level: 2, name: /How Claude Code works in Alook/i })).toBeVisible()
    expect(screen.getByText("What Claude Code can do in Alook")).toBeVisible()
    expect(screen.getByText("Remote Claude Code")).toBeVisible()
    expect(screen.getByText("Unlimited rooms & members")).toBeVisible()
    expect(screen.getByText("Pair with teammates' bots")).toBeVisible()
    expect(screen.getByText("Zero markup, local repo")).toBeVisible()
    expect(container.querySelector('a[href="/claude-group-chat"]')).not.toBeNull()
    expect(container.querySelector('a[href="/tutorials/codex-and-claude-code"]')).not.toBeNull()
    expect(container.querySelector('a[href="/compare/alook-vs-myclaw"]')).not.toBeNull()

    const schema = container.querySelector('script[type="application/ld+json"]')?.textContent ?? ""
    expect(schema).toContain('"HowTo"')
    expect(schema).toContain('"FAQPage"')
    expect(schema).toContain('"BreadcrumbList"')
  })

  it("links /agents/codex to /chatgpt-group-chat in Pair & compare", () => {
    const codex = getAgentRuntimePage("codex")!
    const { container } = render(<AgentDetailView agent={codex} />)
    const relatedSection = container.querySelector('section[aria-labelledby="agent-related-heading"]')
    expect(relatedSection?.querySelector('a[href="/chatgpt-group-chat"]')).not.toBeNull()
    expect(relatedSection?.querySelector('a[href="/tools/agents-md-generator"]')).not.toBeNull()
    expect(relatedSection?.querySelector('a[href="/tools/mcp-config-converter"]')).not.toBeNull()
    expect(relatedSection?.querySelector('a[href="/blog/remote-control-claude-code-and-codex-from-phone"]')).not.toBeNull()
  })

  it("links agent detail pages to relevant offline tools and cross-zone alternatives guides", () => {
    const expectedLinks: readonly [string, readonly string[]][] = [
      ["claude-code", ["/tools/claude-code-session-viewer", "/tools/agents-md-generator", "/tools/claude-code-guardrails-builder", "/tools/claude-context-window-calculator", "/blog/remote-control-claude-code-and-codex-from-phone"]],
      ["codex", ["/tools/agents-md-generator", "/tools/mcp-config-converter", "/blog/remote-control-claude-code-and-codex-from-phone"]],
      ["cursor", ["/tools/agents-md-generator", "/tools/mcp-config-converter", "/tools/skill-md-generator"]],
      ["opencode", ["/tools/skill-md-generator"]],
      ["grok", ["/blog/grok-bot-alternatives"]],
    ]
    for (const [slug, hrefs] of expectedLinks) {
      const agent = getAgentRuntimePage(slug)!
      const { container, unmount } = render(<AgentDetailView agent={agent} />)
      const relatedSection = container.querySelector('section[aria-labelledby="agent-related-heading"]')
      for (const href of hrefs) {
        expect(relatedSection?.querySelector(`a[href="${href}"]`)).not.toBeNull()
      }
      unmount()
    }
  })

  it("renders zero raw Markdown backticks, balanced Pair & compare grids, and plain-English first capability rows across all agent pages", () => {
    for (const agent of AGENT_RUNTIME_PAGES) {
      const { container, unmount } = render(<AgentDetailView agent={agent} />)
      const text = container.textContent ?? ""
      expect(text).not.toContain("`")
      expect(text).not.toMatch(/no credit card needed/i)
      const heading = container.querySelector("h1")!
      expect(heading.querySelector('[data-slot="hand-accent"]')?.textContent?.replace(/\s+/g, " ")).toBe(agent.name)
      expect(agent.heroDescription.trim().split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(20)
      expect(agent.capabilities[0]?.value.toLowerCase()).not.toContain("daemon")
      const relatedSection = container.querySelector('section[aria-labelledby="agent-related-heading"]')
      if (relatedSection) {
        const cardCount = relatedSection.querySelectorAll("a").length
        expect(cardCount === 3 || cardCount % 2 === 0).toBe(true)
      }
      if (agent.slug === "antigravity") {
        expect(text).not.toContain("DESIGN.md")
        expect(text).not.toContain("Ego Lite")
        expect(text).not.toContain("worktree")
      }
      unmount()
    }
  })

  it("keeps merged detail FAQs deduplicated with at most one billing or token-markup question per agent", () => {
    const billingPattern = /\b(billed|billing|token markup|token usage|plan limits|pay alook)\b/i
    for (const agent of AGENT_RUNTIME_PAGES) {
      const faqs = getAgentDetailFaqs(agent)
      const normalizedQuestions = faqs.map((faq) => faq.question.trim().toLowerCase())
      expect(new Set(normalizedQuestions).size).toBe(faqs.length)
      const billingFaqs = faqs.filter((faq) => billingPattern.test(faq.question))
      expect(billingFaqs).toHaveLength(1)
    }
  })
})
