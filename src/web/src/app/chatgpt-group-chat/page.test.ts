import { describe, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ headers: vi.fn(), getSession: vi.fn() }))
vi.mock("next/headers", () => ({ headers: mocks.headers }))
vi.mock("@/lib/session", () => ({ getSession: mocks.getSession }))
vi.mock("@/components/home/campaign-landing-page", () => ({ CampaignLandingPage: () => null }))
import Page, { metadata } from "./page"
import { CampaignLandingPage } from "@/components/home/campaign-landing-page"
import { CAMPAIGN_LANDING_PAGES } from "@/components/home/campaign-landing-content"

describe("chatgpt-group-chat landing page", () => {
  it("renders the client session boundary without reading request credentials", () => {
    const page = Page()
    expect(page.type).toBe(CampaignLandingPage)
    expect(page.props).toEqual({ variant: "chatgpt-group-chat" })
    expect(mocks.headers).not.toHaveBeenCalled()
    expect(mocks.getSession).not.toHaveBeenCalled()
  })

  it("exports canonical SEO metadata for /chatgpt-group-chat", () => {
    const content = CAMPAIGN_LANDING_PAGES["chatgpt-group-chat"]
    expect(metadata.title).toEqual({ absolute: content.meta.title })
    expect(metadata.description).toBe(content.meta.description)
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/chatgpt-group-chat")
  })
})
