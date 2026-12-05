import { describe, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ headers: vi.fn(), getSession: vi.fn() }))
vi.mock("next/headers", () => ({ headers: mocks.headers }))
vi.mock("@/lib/session", () => ({ getSession: mocks.getSession }))
vi.mock("@/components/home/discord-alternative-page", () => ({ DiscordAlternativePage: () => null }))
import Page, { metadata } from "./page"
import { DiscordAlternativePage } from "@/components/home/discord-alternative-page"
import {
  DISCORD_ALTERNATIVE_META_DESCRIPTION,
  DISCORD_ALTERNATIVE_META_TITLE,
} from "@/components/home/discord-alternative-content"

describe("discord-alternative landing page", () => {
  it("renders the client session boundary without reading request credentials", () => {
    const page = Page()
    expect(page.type).toBe(DiscordAlternativePage)
    expect(mocks.headers).not.toHaveBeenCalled()
    expect(mocks.getSession).not.toHaveBeenCalled()
  })

  it("exports canonical SEO metadata for /discord-alternative", () => {
    expect(metadata.title).toEqual({ absolute: DISCORD_ALTERNATIVE_META_TITLE })
    expect(metadata.description).toBe(DISCORD_ALTERNATIVE_META_DESCRIPTION)
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/discord-alternative")
  })
})
