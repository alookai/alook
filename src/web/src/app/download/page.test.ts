import { describe, expect, it, vi } from "vitest"
import { BRAND_SLOGAN } from "@/lib/brand-copy"

const mocks = vi.hoisted(() => ({
  headers: vi.fn(),
}))

vi.mock("next/headers", () => ({ headers: mocks.headers }))
vi.mock("@/components/download/download-page-client", () => ({ DownloadPageClient: () => null }))

import DownloadPage, { metadata } from "./page"
import { DownloadPageClient } from "@/components/download/download-page-client"

describe("static download page", () => {
  it("renders the client download boundary without reading request headers", () => {
    const page = DownloadPage()
    expect(page.type).toBe(DownloadPageClient)
    expect(mocks.headers).not.toHaveBeenCalled()
  })

  it("aligns /download SEO metadata with Alook's multi-agent collaboration positioning without browser-clash terms", () => {
    expect(metadata.title).toEqual({ absolute: `Download Alook | ${BRAND_SLOGAN}` })
    expect(metadata.description).toContain("team, friends, and AI agents")
    expect(metadata.description).not.toMatch(/\bbrowser\b/i)
    expect(metadata.description).not.toMatch(/\bapk\b/i)
  })
})
