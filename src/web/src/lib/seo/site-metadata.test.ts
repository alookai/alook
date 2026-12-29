import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { runInNewContext } from "node:vm"
import { describe, expect, it } from "vitest"
import { BRAND_DESCRIPTION, BRAND_TITLE } from "../brand-copy"
import { webviewGestureContainmentBootstrapScript } from "../native-app-routes"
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
    const webApp = siteStructuredData.find((entry) => entry["@type"] === "WebApplication")
    expect(webApp).not.toHaveProperty("slogan")
    expect(webApp).toMatchObject({
      "@type": "WebApplication",
      "@id": "https://alook.ai/#software",
      name: "Alook",
      url: "https://alook.ai",
      applicationCategory: "CommunicationApplication",
      applicationSubCategory: "Multiplayer AI Team Chat & Community IM",
      license: "https://www.apache.org/licenses/LICENSE-2.0",
      disambiguatingDescription: expect.stringContaining("unrelated to Alook Browser"),
    })
    expect(siteStructuredData.find((entry) => entry["@type"] === "Organization")).toMatchObject({
      "@type": "Organization",
      "@id": "https://alook.ai/#organization",
      name: "Alook",
      alternateName: ["Alook AI", "alook.ai"],
      disambiguatingDescription: expect.stringContaining("unrelated to Alook Browser"),
      url: "https://alook.ai",
      sameAs: [
        "https://github.com/alookai/alook",
        "https://github.com/alookai",
        "https://x.com/alook_ai",
        "https://discord.com/invite/24PHyEHU3M",
        "https://apps.apple.com/app/alook-ai/id6808140039",
        "https://play.google.com/store/apps/details?id=ai.alook.android",
        "https://opensourcealternative.to/project/alook",
        "https://www.uneed.best/tool/alook",
        "https://devhunt.org/tool/alook",
        "https://startupbase.io/@alookai",
        "https://superpublic.org/tools/alook",
        "https://alookteam.substack.com/",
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

  it("scopes iOS WKWebView gesturestart zoom lock via policy bootstrap and exports communityViewport from /c layout", () => {
    const layoutSource = readFileSync(resolve(__dirname, "../../app/layout.tsx"), "utf8")
    expect(layoutSource).toContain("webviewGestureContainmentBootstrapScript")

    const runGesture = (pathname: string, nativeTop: boolean) => {
      const listeners: Array<(event: { preventDefault: () => void }) => void> = []
      const win: Record<string, unknown> = nativeTop
        ? { __ALOOK_NATIVE_RUNTIME__: { platform: "ios", formFactor: "mobile" } }
        : {}
      win.top = win
      runInNewContext(webviewGestureContainmentBootstrapScript, {
        window: win,
        location: { pathname },
        document: {
          addEventListener: (name: string, fn: (event: { preventDefault: () => void }) => void) => {
            if (name === "gesturestart") listeners.push(fn)
          },
        },
      })
      let prevented = false
      listeners.at(-1)?.({ preventDefault: () => { prevented = true } })
      return prevented
    }

    expect(runGesture("/c/me", false)).toBe(true)
    expect(runGesture("/c/preview/abc", true)).toBe(false)
    expect(runGesture("/sign-in", false)).toBe(false)
    expect(runGesture("/sign-in", true)).toBe(true)
    expect(runGesture("/c/invite/tok123456", false)).toBe(false)
    expect(runGesture("/c/invite/tok123456", true)).toBe(true)
    expect(runGesture("/", true)).toBe(false)

    const communityLayoutSource = readFileSync(resolve(__dirname, "../../app/c/layout.tsx"), "utf8")
    expect(communityLayoutSource).toContain("export const viewport: Viewport = communityViewport")
  })
})
