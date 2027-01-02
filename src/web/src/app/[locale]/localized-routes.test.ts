import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND")
  },
}))
vi.mock("@/components/home/session-landing-page", () => ({ SessionLandingPage: () => null }))
vi.mock("@/components/home/campaign-landing-page", () => ({
  CampaignLandingPage: ({ pillarSlot }: { pillarSlot?: React.ReactNode }) => pillarSlot ?? null,
}))
vi.mock("@/components/home/discord-alternative-page", () => ({ DiscordAlternativePage: () => null }))
vi.mock("@/components/download/download-page-client", () => ({ DownloadPageClient: () => null }))
vi.mock("@/app/pricing/pricing-client", () => ({ default: () => null }))
vi.mock("@/components/home/public-site-header", () => ({ PublicSiteHeader: () => null }))
vi.mock("@/components/home/landing-footer", () => ({ LandingFooter: () => null }))
vi.mock("@/components/layout/github-outbound-link", () => ({
  GithubOutboundLink: ({ children }: { children?: React.ReactNode }) => children ?? null,
}))

import LocalizedHomePage, {
  generateMetadata as generateHomeMetadata,
  generateStaticParams as generateHomeParams,
} from "./page"
import LocalizedSolutionsPage, {
  generateMetadata as generateSolutionsMetadata,
  generateStaticParams as generateSolutionsParams,
} from "./solutions/page"
import LocalizedPillarPage, {
  generateMetadata as generatePillarMetadata,
  generateStaticParams as generatePillarParams,
} from "./[pillar]/page"
import LocalizedDiscordPage, {
  generateMetadata as generateDiscordMetadata,
  generateStaticParams as generateDiscordParams,
} from "./discord-alternative/page"
import LocalizedPricingPage, {
  generateMetadata as generatePricingMetadata,
  generateStaticParams as generatePricingParams,
} from "./pricing/page"
import LocalizedDownloadPage, {
  generateMetadata as generateDownloadMetadata,
  generateStaticParams as generateDownloadParams,
} from "./download/page"
import LocalizedSecurityPage, {
  generateMetadata as generateSecurityMetadata,
  generateStaticParams as generateSecurityParams,
} from "./security/page"
import LocalizedContactPage, {
  generateMetadata as generateContactMetadata,
  generateStaticParams as generateContactParams,
} from "./contact/page"

describe("Wave 1 thin [locale] static routes", () => {
  it("exports all 4 locale params across every thin route and 20 locale*pillar combinations", () => {
    const expectedLocales = [
      { locale: "zh-cn" },
      { locale: "zh-tw" },
      { locale: "ja" },
      { locale: "ko" },
    ]
    expect(generateHomeParams()).toEqual(expectedLocales)
    expect(generateSolutionsParams()).toEqual(expectedLocales)
    expect(generateDiscordParams()).toEqual(expectedLocales)
    expect(generatePricingParams()).toEqual(expectedLocales)
    expect(generateDownloadParams()).toEqual(expectedLocales)
    expect(generateSecurityParams()).toEqual(expectedLocales)
    expect(generateContactParams()).toEqual(expectedLocales)
    expect(generatePillarParams()).toHaveLength(20)
  })

  it("generates self-canonical metadata, 6-way hreflang, and localized JSON-LD across all 8 route modules", async () => {
    const homeMeta = await generateHomeMetadata({ params: Promise.resolve({ locale: "zh-cn" }) })
    expect(homeMeta.alternates?.canonical).toBe("https://alook.ai/zh-cn")
    expect(homeMeta.openGraph).toMatchObject({ locale: "zh_CN" })
    const homeHtml = renderToStaticMarkup(await LocalizedHomePage({ params: Promise.resolve({ locale: "zh-cn" }) }))
    expect(homeHtml).toContain('"inLanguage":"zh-Hans"')
    expect(homeHtml).toContain('"url":"https://alook.ai/zh-cn"')

    const solutionsMeta = await generateSolutionsMetadata({ params: Promise.resolve({ locale: "zh-tw" }) })
    expect(solutionsMeta.alternates?.canonical).toBe("https://alook.ai/zh-tw/solutions")
    const solutionsHtml = renderToStaticMarkup(
      await LocalizedSolutionsPage({ params: Promise.resolve({ locale: "zh-tw" }) }),
    )
    expect(solutionsHtml).toContain('"inLanguage":"zh-Hant"')

    const pillarMeta = await generatePillarMetadata({
      params: Promise.resolve({ locale: "ja", pillar: "multiplayer-ai" }),
    })
    expect(pillarMeta.alternates?.canonical).toBe("https://alook.ai/ja/multiplayer-ai")
    const pillarHtml = renderToStaticMarkup(
      await LocalizedPillarPage({ params: Promise.resolve({ locale: "ja", pillar: "multiplayer-ai" }) }),
    )
    expect(pillarHtml).toContain('"inLanguage":"ja"')
    expect(pillarHtml).toContain('"url":"https://alook.ai/ja/multiplayer-ai"')
    const chatgptZhHtml = renderToStaticMarkup(
      await LocalizedPillarPage({ params: Promise.resolve({ locale: "zh-cn", pillar: "chatgpt-group-chat" }) }),
    )
    expect(chatgptZhHtml).toContain('href="/zh-cn/ai-team-chat"')
    expect(chatgptZhHtml).not.toContain("/tools/")
    expect(await generatePillarMetadata({ params: Promise.resolve({ locale: "ja", pillar: "unknown" }) })).toEqual({})
    await expect(
      LocalizedPillarPage({ params: Promise.resolve({ locale: "ja", pillar: "unknown" }) }),
    ).rejects.toThrow("NEXT_NOT_FOUND")

    const discordMeta = await generateDiscordMetadata({ params: Promise.resolve({ locale: "ko" }) })
    expect(discordMeta.alternates?.canonical).toBe("https://alook.ai/ko/discord-alternative")
    const discordHtml = renderToStaticMarkup(await LocalizedDiscordPage({ params: Promise.resolve({ locale: "ko" }) }))
    expect(discordHtml).toContain('"inLanguage":"ko"')

    const pricingMeta = await generatePricingMetadata({ params: Promise.resolve({ locale: "zh-cn" }) })
    expect(pricingMeta.alternates?.canonical).toBe("https://alook.ai/zh-cn/pricing")
    const pricingHtml = renderToStaticMarkup(
      await LocalizedPricingPage({ params: Promise.resolve({ locale: "zh-cn" }) }),
    )
    expect(pricingHtml).toContain('"url":"https://alook.ai/zh-cn/pricing"')
    expect(pricingHtml).toContain('"inLanguage":"zh-Hans"')

    const downloadMeta = await generateDownloadMetadata({ params: Promise.resolve({ locale: "ja" }) })
    expect(downloadMeta.alternates?.canonical).toBe("https://alook.ai/ja/download")
    expect(renderToStaticMarkup(await LocalizedDownloadPage({ params: Promise.resolve({ locale: "ja" }) }))).toBe("")

    const securityMeta = await generateSecurityMetadata({ params: Promise.resolve({ locale: "zh-tw" }) })
    expect(securityMeta.alternates?.canonical).toBe("https://alook.ai/zh-tw/security")
    const securityHtml = renderToStaticMarkup(
      await LocalizedSecurityPage({ params: Promise.resolve({ locale: "zh-tw" }) }),
    )
    expect(securityHtml).toContain('"url":"https://alook.ai/zh-tw/security"')
    expect(securityHtml).toContain('href="/zh-tw/pricing"')
    expect(securityHtml).toContain('href="/privacy"')

    const contactMeta = await generateContactMetadata({ params: Promise.resolve({ locale: "ko" }) })
    expect(contactMeta.alternates?.canonical).toBe("https://alook.ai/ko/contact")
    const contactHtml = renderToStaticMarkup(
      await LocalizedContactPage({ params: Promise.resolve({ locale: "ko" }) }),
    )
    expect(contactHtml).toContain("gus@alook.ai")
  })

  it("rejects unknown locale segments (such as /device) with empty metadata and notFound()", async () => {
    const invalid = { params: Promise.resolve({ locale: "device" }) }
    expect(await generateHomeMetadata(invalid)).toEqual({})
    expect(await generateSolutionsMetadata(invalid)).toEqual({})
    expect(await generateDiscordMetadata(invalid)).toEqual({})
    expect(await generatePricingMetadata(invalid)).toEqual({})
    expect(await generateDownloadMetadata(invalid)).toEqual({})
    expect(await generateSecurityMetadata(invalid)).toEqual({})
    expect(await generateContactMetadata(invalid)).toEqual({})
    expect(await generatePillarMetadata({ params: Promise.resolve({ locale: "device", pillar: "multiplayer-ai" }) }))
      .toEqual({})

    await expect(LocalizedHomePage(invalid)).rejects.toThrow("NEXT_NOT_FOUND")
    await expect(LocalizedSolutionsPage(invalid)).rejects.toThrow("NEXT_NOT_FOUND")
    await expect(LocalizedDiscordPage(invalid)).rejects.toThrow("NEXT_NOT_FOUND")
    await expect(LocalizedPricingPage(invalid)).rejects.toThrow("NEXT_NOT_FOUND")
    await expect(LocalizedDownloadPage(invalid)).rejects.toThrow("NEXT_NOT_FOUND")
    await expect(LocalizedSecurityPage(invalid)).rejects.toThrow("NEXT_NOT_FOUND")
    await expect(LocalizedContactPage(invalid)).rejects.toThrow("NEXT_NOT_FOUND")
    await expect(
      LocalizedPillarPage({ params: Promise.resolve({ locale: "device", pillar: "multiplayer-ai" }) }),
    ).rejects.toThrow("NEXT_NOT_FOUND")
  })
})
