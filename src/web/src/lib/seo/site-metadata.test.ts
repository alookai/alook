import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { BRAND_DESCRIPTION, BRAND_TITLE } from "../brand-copy"
import {
  SITE_OG_IMAGE_URL,
  SITE_URL,
  communityViewport,
  siteMetadata,
  siteStructuredData,
  siteViewport,
} from "./site-metadata"

describe("canonical site metadata", () => {
  it("keeps the shared main and Blog shell defaults in one contract", () => {
    expect(SITE_URL).toBe("https://alook.ai")
    expect(SITE_OG_IMAGE_URL).toMatch(/^\/social\/readme-card-[a-f0-9]{12}\.png$/)
    expect(siteMetadata.metadataBase).toEqual(new URL(SITE_URL))
    expect(siteMetadata.title).toMatchObject({ default: BRAND_TITLE, template: "%s — Alook" })
    expect(siteMetadata.description).toBe(BRAND_DESCRIPTION)
    expect(siteMetadata.alternates).toMatchObject({
      canonical: SITE_URL,
      types: { "text/markdown": "/llms.txt" },
    })
    expect(siteStructuredData.find((entry) => entry["@type"] === "WebApplication")).not.toHaveProperty("slogan")
    expect(siteStructuredData.find((entry) => entry["@type"] === "Organization")).toMatchObject({
      "@type": "Organization",
      name: "Alook",
      alternateName: ["Alook AI", "alook.ai"],
      url: "https://alook.ai",
      sameAs: [
        "https://github.com/alookai/alook",
        "https://x.com/alook_ai",
        "https://discord.com/invite/24PHyEHU3M",
        "https://apps.apple.com/app/alook-ai/id6808140039",
        "https://play.google.com/store/apps/details?id=ai.alook.android",
      ],
      slogan: expect.any(String),
    })
    expect(siteViewport).toMatchObject({
      width: "device-width",
      initialScale: 1,
    })
    expect(siteViewport.maximumScale).toBeUndefined()
    expect(siteViewport.userScalable).toBeUndefined()
    expect(communityViewport).toMatchObject({
      width: "device-width",
      initialScale: 1,
      maximumScale: 1,
      userScalable: false,
    })
    expect(siteStructuredData.map((entry) => entry["@type"])).toEqual([
      "WebApplication",
      "Organization",
    ])
  })

  it("scopes iOS WKWebView gesturestart zoom lock to /c and exports communityViewport from /c layout", () => {
    const layoutSource = readFileSync(resolve(__dirname, "../../app/layout.tsx"), "utf8")
    expect(layoutSource).toContain("addEventListener('gesturestart'")
    expect(layoutSource).toContain("location.pathname === '/c' || location.pathname.startsWith('/c/')")
    expect(layoutSource).toContain("e.preventDefault()")

    const communityLayoutSource = readFileSync(resolve(__dirname, "../../app/c/layout.tsx"), "utf8")
    expect(communityLayoutSource).toContain("export const viewport: Viewport = communityViewport")
  })
})
