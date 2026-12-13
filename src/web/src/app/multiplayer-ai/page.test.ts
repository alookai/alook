import { describe, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ headers: vi.fn(), getSession: vi.fn() }))
vi.mock("next/headers", () => ({ headers: mocks.headers }))
vi.mock("@/lib/session", () => ({ getSession: mocks.getSession }))
vi.mock("@/components/home/multiplayer-ai-page", () => ({ MultiplayerAiPage: () => null }))
import Page, { metadata } from "./page"
import { MultiplayerAiPage } from "@/components/home/multiplayer-ai-page"
import {
  MULTIPLAYER_AI_META_DESCRIPTION,
  MULTIPLAYER_AI_META_TITLE,
} from "@/components/home/multiplayer-ai-content"

describe("multiplayer-ai landing page", () => {
  it("renders the client session boundary without reading request credentials", () => {
    const page = Page()
    expect(page.type).toBe(MultiplayerAiPage)
    expect(mocks.headers).not.toHaveBeenCalled()
    expect(mocks.getSession).not.toHaveBeenCalled()
  })

  it("exports canonical SEO metadata for /multiplayer-ai", () => {
    expect(metadata.title).toEqual({ absolute: MULTIPLAYER_AI_META_TITLE })
    expect(metadata.description).toBe(MULTIPLAYER_AI_META_DESCRIPTION)
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/multiplayer-ai")
  })
})
