import { createElement, type ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import { TemplatesClient } from "./client"
import { TEMPLATES, TEMPLATE_CATEGORIES } from "@/lib/templates"
import { devopsMonitor } from "@/lib/templates/presets/devops-monitor"

vi.mock("@/lib/analytics", () => ({
  trackTemplatesBrowsed: vi.fn(),
}))

vi.mock("@/components/layout/public-layout", () => ({
  PublicLayout: ({ children }: { children?: ReactNode }) =>
    createElement("div", { "data-mock": "layout" }, children),
  ZoneLink: ({ children, href }: { children?: ReactNode; href: string }) =>
    createElement("a", { href }, children),
}))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}))

vi.mock("next/link", () => ({
  default: ({ children, href }: { children?: ReactNode; href: string }) =>
    createElement("a", { href, "data-next-link": "true" }, children),
}))

describe("TemplatesClient heading outline", () => {
  it("links to the one-person company guide", () => {
    const rendered = render(createElement(TemplatesClient, {
      templates: [devopsMonitor],
      categories: ["Developer"],
    }))
    const guide = Array.from(rendered.container.querySelectorAll("a")).find(
      (link) => link.textContent?.includes("run a one-person company with an AI agent team"),
    )
    expect(guide?.getAttribute("href")).toBe("/blog/personal-ai-company")
    expect(guide?.getAttribute("data-next-link")).toBeNull()
  })

  it("steps H1 → H2 → H3 without skipping a level", () => {
    const rendered = render(createElement(TemplatesClient, {
      templates: [devopsMonitor],
      categories: ["Developer"],
    }))

    const levels = Array.from(
      rendered.container.querySelectorAll("h1, h2, h3, h4, h5, h6"),
      (heading) => Number(heading.tagName.slice(1)),
    )
    expect(levels).toEqual([1, 2, 3])
    for (let index = 1; index < levels.length; index++) {
      expect(levels[index]! - levels[index - 1]!).toBeLessThanOrEqual(1)
    }
  })

  it("renders concise action-first descriptions within SEO and card bounds without boilerplate prefixes", () => {
    const rendered = render(createElement(TemplatesClient, {
      templates: TEMPLATES,
      categories: TEMPLATE_CATEGORIES,
    }))
    for (const template of TEMPLATES) {
      expect(template.description).not.toMatch(/^Use the Alook\b/i)
      expect(template.description.length).toBeGreaterThanOrEqual(100)
      expect(template.description.length).toBeLessThanOrEqual(120)
    }
    expect(rendered.container.querySelector("footer")).not.toBeNull()
  })
})
