import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ headers: vi.fn() }))
vi.mock("next/headers", () => ({ headers: mocks.headers }))
vi.mock("@/components/home/campaign-landing-page", () => ({
  CampaignLandingPage: ({ variant }: { variant: string }) => variant,
}))
import Page, { metadata } from "./page"
import { CAMPAIGN_LANDING_PAGES } from "@/components/home/campaign-landing-content"

describe("slack-alternative landing page", () => {
  it("renders slack-alternative variant with WebPage and BreadcrumbList JSON-LD", () => {
    const html = renderToStaticMarkup(Page())
    expect(mocks.headers).not.toHaveBeenCalled()
    expect(html).toContain("slack-alternative")
    expect(html).toContain('"@type":"WebPage"')
    expect(html).toContain('"@type":"BreadcrumbList"')
    expect(html).toContain('"url":"https://alook.ai/slack-alternative"')
  })

  it("exports canonical SEO metadata and markdown alternate for /slack-alternative", () => {
    const content = CAMPAIGN_LANDING_PAGES["slack-alternative"]
    expect(metadata.title).toEqual({ absolute: content.meta.title })
    expect(metadata.description).toBe(content.meta.description)
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/slack-alternative")
    expect(metadata.alternates?.types?.["text/markdown"]).toBe("/slack-alternative.md")
  })
})
