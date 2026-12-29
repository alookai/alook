import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ headers: vi.fn() }))
vi.mock("next/headers", () => ({ headers: mocks.headers }))
vi.mock("@/components/home/discord-alternative-page", () => ({ DiscordAlternativePage: () => null }))
import Page, { metadata } from "./page"
import { DiscordAlternativePage } from "@/components/home/discord-alternative-page"
import { LANDING_RELEASE_PREVIEW } from "@/lib/changelog-summary"
import {
  DISCORD_ALTERNATIVE_META_DESCRIPTION,
  DISCORD_ALTERNATIVE_META_TITLE,
} from "@/components/home/discord-alternative-content"

describe("discord-alternative landing page", () => {
  it("renders WebPage and BreadcrumbList JSON-LD without reading request credentials", () => {
    const page = Page()
    const children = Array.isArray(page.props.children) ? page.props.children : [page.props.children]
    const clientChild = children.find((child: { type?: unknown }) => child?.type === DiscordAlternativePage)
    expect(clientChild?.props.releasePreview).toBe(LANDING_RELEASE_PREVIEW)
    expect(clientChild?.props.pillarSlot).toBeDefined()
    const html = renderToStaticMarkup(page)
    expect(mocks.headers).not.toHaveBeenCalled()
    expect(html).toContain('"@type":"WebPage"')
    expect(html).toContain('"@type":"BreadcrumbList"')
    expect(html).toContain('"url":"https://alook.ai/discord-alternative"')
    expect(html).toContain('"dateModified":"2026-12-29"')
    expect(html).toContain('"isPartOf":{"@id":"https://alook.ai/#website"}')
    expect(html).toContain('"about":{"@id":"https://alook.ai/#software"}')
  })

  it("exports canonical SEO metadata and markdown alternate for /discord-alternative", () => {
    expect(metadata.title).toEqual({ absolute: DISCORD_ALTERNATIVE_META_TITLE })
    expect(metadata.description).toBe(DISCORD_ALTERNATIVE_META_DESCRIPTION)
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/discord-alternative")
    expect(metadata.alternates?.types?.["text/markdown"]).toBe("/discord-alternative.md")
  })
})
