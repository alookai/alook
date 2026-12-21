import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ headers: vi.fn() }))
vi.mock("next/headers", () => ({ headers: mocks.headers }))
vi.mock("@/components/home/campaign-landing-page", () => ({
  CampaignLandingPage: ({ variant }: { variant: string }) => variant,
}))
import Page, { metadata } from "./page"
import {
  MULTIPLAYER_AI_META_DESCRIPTION,
  MULTIPLAYER_AI_META_TITLE,
} from "@/components/home/multiplayer-ai-content"

describe("multiplayer-ai landing page", () => {
  it("renders multiplayer-ai variant with WebPage and BreadcrumbList JSON-LD without reading request credentials", () => {
    const html = renderToStaticMarkup(Page())
    expect(mocks.headers).not.toHaveBeenCalled()
    expect(html).toContain("multiplayer-ai")
    expect(html).toContain('"@type":"WebPage"')
    expect(html).toContain('"@type":"BreadcrumbList"')
    expect(html).toContain('"url":"https://alook.ai/multiplayer-ai"')
  })

  it("exports canonical SEO metadata and markdown alternate for /multiplayer-ai", () => {
    expect(metadata.title).toEqual({ absolute: MULTIPLAYER_AI_META_TITLE })
    expect(metadata.description).toBe(MULTIPLAYER_AI_META_DESCRIPTION)
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/multiplayer-ai")
    expect(metadata.alternates?.types?.["text/markdown"]).toBe("/multiplayer-ai.md")
  })
})
