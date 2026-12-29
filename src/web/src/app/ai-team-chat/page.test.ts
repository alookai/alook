import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ headers: vi.fn() }))
vi.mock("next/headers", () => ({ headers: mocks.headers }))
vi.mock("@/components/home/campaign-landing-page", () => ({
  CampaignLandingPage: ({ variant }: { variant: string }) => variant,
}))
import Page, { metadata } from "./page"
import { CAMPAIGN_LANDING_PAGES } from "@/components/home/campaign-landing-content"

describe("ai-team-chat landing page", () => {
  it("renders ai-team-chat variant with WebPage and BreadcrumbList JSON-LD", () => {
    const html = renderToStaticMarkup(Page())
    expect(mocks.headers).not.toHaveBeenCalled()
    expect(html).toContain("ai-team-chat")
    expect(html).toContain('"@type":"WebPage"')
    expect(html).toContain('"@type":"BreadcrumbList"')
    expect(html).toContain('"url":"https://alook.ai/ai-team-chat"')
  })

  it("exports canonical SEO metadata and markdown alternate for /ai-team-chat", () => {
    const content = CAMPAIGN_LANDING_PAGES["ai-team-chat"]
    expect(metadata.title).toEqual({ absolute: content.meta.title })
    expect(metadata.description).toBe(content.meta.description)
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/ai-team-chat")
    expect(metadata.alternates?.types?.["text/markdown"]).toBe("/ai-team-chat.md")
  })
})
