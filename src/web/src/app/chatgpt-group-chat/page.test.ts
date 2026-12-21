import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ headers: vi.fn() }))
vi.mock("next/headers", () => ({ headers: mocks.headers }))
vi.mock("@/components/home/campaign-landing-page", () => ({
  CampaignLandingPage: ({ variant }: { variant: string }) => variant,
}))
import Page, { metadata } from "./page"
import { CAMPAIGN_LANDING_PAGES } from "@/components/home/campaign-landing-content"

describe("chatgpt-group-chat landing page", () => {
  it("renders chatgpt-group-chat variant with WebPage and BreadcrumbList JSON-LD", () => {
    const html = renderToStaticMarkup(Page())
    expect(mocks.headers).not.toHaveBeenCalled()
    expect(html).toContain("chatgpt-group-chat")
    expect(html).toContain('"@type":"WebPage"')
    expect(html).toContain('"@type":"BreadcrumbList"')
    expect(html).toContain('"url":"https://alook.ai/chatgpt-group-chat"')
  })

  it("exports canonical SEO metadata and markdown alternate for /chatgpt-group-chat", () => {
    const content = CAMPAIGN_LANDING_PAGES["chatgpt-group-chat"]
    expect(metadata.title).toEqual({ absolute: content.meta.title })
    expect(metadata.description).toBe(content.meta.description)
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/chatgpt-group-chat")
    expect(metadata.alternates?.types?.["text/markdown"]).toBe("/chatgpt-group-chat.md")
  })
})
