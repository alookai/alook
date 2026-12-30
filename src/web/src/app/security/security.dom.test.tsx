import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import { buildSecurityMd } from "@/lib/seo/markdown-mirrors"
import SecurityPage from "./page"
import { SECURITY_FAQS } from "./security-content"

vi.mock("./security.module.css", () => ({
  default: new Proxy({}, { get: (_target, key) => String(key) }),
}))

describe("SecurityPage", () => {
  it("renders frameless plain-language copy, local privacy blocking, Hide My Bots, and synced JSON-LD / Markdown", () => {
    const { container } = render(<SecurityPage />)
    const heading = screen.getByRole("heading", { level: 1 })
    expect(heading).toHaveTextContent("Your files stay on your computer")
    expect(heading.textContent?.trim()).not.toMatch(/\.$/)
    expect(heading.querySelector('[data-slot="hand-accent"]')?.textContent).toBe("computer")

    const sublineWords = (container.querySelector("header p:nth-of-type(2)")?.textContent ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
    expect(sublineWords.length).toBeLessThanOrEqual(20)

    // No legacy blurry static screenshots anywhere on /security
    expect(container.querySelector('img[src*="/landing/posters/server"]')).toBeNull()

    // No corporate numbered kickers, internal tiers, credentials jargon, or OS-sandbox overclaims
    const visibleClone = container.cloneNode(true) as HTMLElement
    for (const node of visibleClone.querySelectorAll("script, style")) node.remove()
    const visibleText = visibleClone.textContent ?? ""
    expect(visibleText).not.toMatch(/\b0[1-4]\s*·/)
    expect(visibleText).not.toMatch(/\bTier\s+[0-2]\b/i)
    expect(visibleText).not.toMatch(/\bcredentials\b/i)
    expect(visibleText).not.toMatch(/\bOS[- ]level sandbox\b/i)
    expect(visibleText).not.toMatch(/Privacy filters/i)

    // Self-host footer wraps cleanly without an orphan middle dot between links
    const selfHostFooter = container.querySelector(".selfHostFooter")
    expect(selfHostFooter).not.toBeNull()
    expect(selfHostFooter?.textContent).not.toContain("·")
    expect(screen.getByRole("link", { name: "Compare plans" })).toHaveAttribute("href", "/pricing")
    expect(screen.getByRole("link", { name: "Ask a security question" })).toHaveAttribute("href", "/contact")
    const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "./security.module.css"), "utf8")
    expect(css).toMatch(/\.selfHostFooter\s*\{[^}]*gap:\s*4px 16px/)

    // Key everyday-user protections and accurate v0.1.101 mechanisms
    expect(screen.getByText(/Home → Privacy/)).toBeInTheDocument()
    expect(screen.getByText(/Blocked locally — message was not sent/)).toBeInTheDocument()
    expect(screen.getByText(/Hide My Bots is on by default/)).toBeInTheDocument()
    expect(screen.getByText(/zero token markup/i)).toBeInTheDocument()
    expect(screen.getByText(/Nothing syncs from your disk automatically/)).toBeInTheDocument()
    expect(screen.getAllByText("npx @alook/app onboard").length).toBeGreaterThanOrEqual(1)
    expect(screen.getByRole("link", { name: /Read the code on GitHub/ })).toHaveAttribute(
      "href",
      "https://github.com/alookai/alook",
    )

    // 1:1 parity across visible FAQ, FAQPage JSON-LD, and /security.md
    const schemaScript = container.querySelector('script[type="application/ld+json"]')?.textContent ?? ""
    const parsed = JSON.parse(schemaScript) as { "@graph": Array<Record<string, unknown>> }
    const faqNode = parsed["@graph"].find((entry) => entry["@type"] === "FAQPage") as {
      mainEntity: Array<{ name: string; acceptedAnswer: { text: string } }>
    }
    expect(faqNode.mainEntity).toHaveLength(5)
    expect(faqNode.mainEntity).toHaveLength(SECURITY_FAQS.length)

    const markdown = buildSecurityMd()
    for (const faq of SECURITY_FAQS) {
      expect(screen.getByText(faq.question)).toBeInTheDocument()
      expect(screen.getByText(faq.answer)).toBeInTheDocument()
      expect(markdown).toContain(`### ${faq.question}`)
      expect(markdown).toContain(faq.answer)
    }
    expect(markdown).toContain("Home → Privacy")
    expect(markdown).toContain("Hide My Bots")

    // Cloud hosting, authorized sub-processors (strictly DPA Annex III), GDPR DPA & disclosure
    expect(screen.getByText("Cloud hosting, encryption, and EU self-hosting")).toBeInTheDocument()
    expect(screen.getByText("Authorized sub-processors")).toBeInTheDocument()
    expect(screen.getByText("Cloudflare, Inc.")).toBeInTheDocument()
    expect(screen.getByText("Resend, Inc.")).toBeInTheDocument()
    expect(screen.getByText("Stripe, Inc.")).toBeInTheDocument()
    expect(screen.getByRole("link", { name: /Data Processing Addendum \(DPA\)/ })).toHaveAttribute("href", "/dpa")
    expect(screen.getByRole("link", { name: "Read the full DPA" })).toHaveAttribute("href", "/dpa")
    expect(screen.getByRole("link", { name: "security@alook.ai" })).toHaveAttribute(
      "href",
      "mailto:security@alook.ai",
    )
    expect(screen.getByRole("link", { name: "View /.well-known/security.txt" })).toHaveAttribute(
      "href",
      "/.well-known/security.txt",
    )
    expect(markdown).toContain("Cloudflare, Inc.")
    expect(markdown).toContain("Resend, Inc.")
    expect(markdown).toContain("Stripe, Inc. (and affiliates, e.g. Stripe Payments Europe, Ltd.)")
    expect(markdown).toContain("https://alook.ai/dpa")
    expect(markdown).toContain("https://alook.ai/.well-known/security.txt")
    expect(container.querySelector("hr")).toBeNull()
  })
})
