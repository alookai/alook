import { describe, expect, it } from "vitest"
import { expectToolJsonLd } from "@/test/tool-dom-test-helpers"
import { render, screen } from "@/test/react-dom-harness"
import { LIVE_TOOLS } from "@/lib/tools/tools-catalog"
import ToolsHubPage, { metadata } from "./page"

describe("ToolsHubPage", () => {
  it("exports canonical SEO metadata for /tools", () => {
    expect(metadata.title).toEqual({
      absolute: "Free Local Developer Tools for AI Coding Teams — Alook",
    })
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/tools")
    expect(String(metadata.description).length).toBeLessThanOrEqual(155)
  })

  it("renders hero, rubber stamp, live tool cards with zero fake coming-soon cards, and CollectionPage JSON-LD", () => {
    const { container } = render(<ToolsHubPage />)

    expect(screen.getByTestId("mock-public-header")).toHaveAttribute("data-path", "/tools")
    const heading = screen.getByRole("heading", { level: 1 })
    expect(heading).toHaveTextContent("Free local developer tools")
    expect(heading.querySelectorAll('[data-slot="hand-accent"]')).toHaveLength(1)

    const stamp = container.querySelector('[data-slot="tool-local-free-stamp"]')
    expect(stamp).not.toBeNull()
    expect(stamp).toHaveTextContent("100% LOCAL & FREE")

    expect(container.querySelector(".uppercase")).toBeNull()
    expect(container.textContent?.toLowerCase()).not.toContain("coming soon")
    expect(container.textContent).toContain("Free ($0)")
    expect(container.textContent).toContain("Studio ($20/mo)")
    expect(container.textContent).toContain("House ($40/mo)")

    expect(LIVE_TOOLS).toHaveLength(10)
    expect(container.querySelector(".line-clamp-2")).toBeNull()
    for (const tool of LIVE_TOOLS) {
      const link = container.querySelector(`a[href="${tool.href}"]`)
      expect(link).not.toBeNull()
      expect(link).toHaveTextContent(tool.name)
      expect(link).toHaveTextContent(tool.hubSummary)
    }

    expectToolJsonLd(container, { types: ["CollectionPage", "BreadcrumbList"] })
  })
})
