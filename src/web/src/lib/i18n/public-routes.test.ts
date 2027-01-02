import { describe, expect, it } from "vitest"
import {
  LOCALE_URL_SEGMENTS,
  PUBLIC_LOCALES,
  WAVE1_CAMPAIGN_PILLAR_SLUGS,
  WAVE1_LOCALIZED_PATHS,
  buildWave1HreflangAlternates,
  fromLocaleUrlSegment,
  generateLocalizedStaticParams,
  isCrossLocaleNavigation,
  isLocalizedPublicLocale,
  isLocalizedWave1Path,
  isWave1CampaignPillarSlug,
  localizePublicPath,
  localizePublicUrl,
  stripLocalePrefix,
  toBcp47LangTag,
  toLocaleUrlPrefix,
  toLocaleUrlSegment,
  toOgAlternateLocales,
  toOgLocale,
  toPublicLocale,
} from "./public-routes"

describe("public-routes i18n SEO SSOT", () => {
  it("maps internal locales to BCP-47 tags, OG locales, and lowercase URL prefixes", () => {
    expect(PUBLIC_LOCALES).toEqual(["en", "zh-CN", "zh-TW", "ja", "ko"])
    expect(WAVE1_LOCALIZED_PATHS).toHaveLength(12)
    expect(WAVE1_CAMPAIGN_PILLAR_SLUGS).toHaveLength(5)
    expect(generateLocalizedStaticParams()).toEqual(
      LOCALE_URL_SEGMENTS.map((locale) => ({ locale })),
    )

    expect(toBcp47LangTag("en")).toBe("en")
    expect(toBcp47LangTag("zh-CN")).toBe("zh-Hans")
    expect(toBcp47LangTag("zh-TW")).toBe("zh-Hant")
    expect(toBcp47LangTag("ja")).toBe("ja")
    expect(toBcp47LangTag("ko")).toBe("ko")

    expect(toOgLocale("en")).toBe("en_US")
    expect(toOgLocale("zh-CN")).toBe("zh_CN")
    expect(toOgLocale("zh-TW")).toBe("zh_TW")
    expect(toOgLocale("ja")).toBe("ja_JP")
    expect(toOgLocale("ko")).toBe("ko_KR")
    expect(toOgAlternateLocales("zh-CN")).toEqual(["en_US", "zh_TW", "ja_JP", "ko_KR"])

    expect(toLocaleUrlSegment("en")).toBe("")
    expect(toLocaleUrlSegment("zh-CN")).toBe("zh-cn")
    expect(toLocaleUrlPrefix("en")).toBe("")
    expect(toLocaleUrlPrefix("zh-TW")).toBe("/zh-tw")
    expect(fromLocaleUrlSegment("zh-cn")).toBe("zh-CN")
    expect(fromLocaleUrlSegment("ZH-TW")).toBe("zh-TW")
    expect(fromLocaleUrlSegment("ja")).toBe("ja")
    expect(fromLocaleUrlSegment("ko")).toBe("ko")
    expect(fromLocaleUrlSegment("fr")).toBeNull()
    expect(isLocalizedPublicLocale("zh-CN")).toBe(true)
    expect(isLocalizedPublicLocale("en")).toBe(false)
    expect(isLocalizedPublicLocale("fr")).toBe(false)
    expect(toPublicLocale("ja")).toBe("ja")
    expect(toPublicLocale("en")).toBe("en")
    expect(toPublicLocale("fr")).toBe("en")
  })

  it("strips locale prefixes case-insensitively and classifies Wave 1 paths and pillars", () => {
    expect(stripLocalePrefix("/")).toEqual({
      locale: "en",
      basePath: "/",
      matchedSegment: null,
      isExplicitEnPrefix: false,
    })
    expect(stripLocalePrefix("/zh-cn")).toEqual({
      locale: "zh-CN",
      basePath: "/",
      matchedSegment: "zh-cn",
      isExplicitEnPrefix: false,
    })
    expect(stripLocalePrefix("/ZH-TW/pricing/")).toEqual({
      locale: "zh-TW",
      basePath: "/pricing",
      matchedSegment: "zh-tw",
      isExplicitEnPrefix: false,
    })
    expect(stripLocalePrefix("/en")).toEqual({
      locale: "en",
      basePath: "/",
      matchedSegment: "en",
      isExplicitEnPrefix: true,
    })
    expect(stripLocalePrefix("/EN/solutions")).toEqual({
      locale: "en",
      basePath: "/solutions",
      matchedSegment: "en",
      isExplicitEnPrefix: true,
    })
    expect(stripLocalePrefix("/pricing")).toEqual({
      locale: "en",
      basePath: "/pricing",
      matchedSegment: null,
      isExplicitEnPrefix: false,
    })

    expect(isLocalizedWave1Path("/")).toBe(true)
    expect(isLocalizedWave1Path("/pricing/")).toBe(true)
    expect(isLocalizedWave1Path("/solutions")).toBe(true)
    expect(isLocalizedWave1Path("/compare")).toBe(false)
    expect(isLocalizedWave1Path("/tools")).toBe(false)
    expect(isLocalizedWave1Path("/agents")).toBe(false)
    expect(isWave1CampaignPillarSlug("multiplayer-ai")).toBe(true)
    expect(isWave1CampaignPillarSlug("discord-alternative")).toBe(false)
  })

  it("localizes Wave 1 paths with query/hash preservation and detects cross-locale transitions", () => {
    expect(localizePublicPath("/", "en")).toBe("/")
    expect(localizePublicPath("/", "zh-CN")).toBe("/zh-cn")
    expect(localizePublicPath("/#workspace", "ja")).toBe("/ja#workspace")
    expect(localizePublicPath("/pricing?utm_source=x#faq", "zh-TW")).toBe("/zh-tw/pricing?utm_source=x#faq")
    expect(localizePublicPath("/pricing#faq?a=1", "ko")).toBe("/ko/pricing#faq?a=1")
    expect(localizePublicPath("/zh-cn/pricing", "en")).toBe("/pricing")
    expect(localizePublicPath("/zh-cn/compare", "zh-CN")).toBe("/compare")
    expect(localizePublicPath("/compare", "zh-CN")).toBe("/compare")
    expect(localizePublicPath("/guides/", "en")).toBe("/guides/")
    expect(localizePublicPath("https://alook.ai/pricing", "zh-CN")).toBe("https://alook.ai/pricing")
    expect(localizePublicPath("//evil.example/pricing", "zh-CN")).toBe("//evil.example/pricing")

    expect(localizePublicUrl("/", "en")).toBe("https://alook.ai")
    expect(localizePublicUrl("/", "zh-CN")).toBe("https://alook.ai/zh-cn")
    expect(localizePublicUrl("/solutions", "ja")).toBe("https://alook.ai/ja/solutions")

    expect(buildWave1HreflangAlternates("/")).toEqual({
      en: "https://alook.ai",
      "zh-Hans": "https://alook.ai/zh-cn",
      "zh-Hant": "https://alook.ai/zh-tw",
      ja: "https://alook.ai/ja",
      ko: "https://alook.ai/ko",
      "x-default": "https://alook.ai",
    })
    expect(buildWave1HreflangAlternates("/pricing")).toEqual({
      en: "https://alook.ai/pricing",
      "zh-Hans": "https://alook.ai/zh-cn/pricing",
      "zh-Hant": "https://alook.ai/zh-tw/pricing",
      ja: "https://alook.ai/ja/pricing",
      ko: "https://alook.ai/ko/pricing",
      "x-default": "https://alook.ai/pricing",
    })

    expect(isCrossLocaleNavigation("/zh-cn/pricing", "zh-CN")).toBe(false)
    expect(isCrossLocaleNavigation("/compare", "zh-CN")).toBe(true)
    expect(isCrossLocaleNavigation("/agents", "ja")).toBe(true)
    expect(isCrossLocaleNavigation("/zh-cn/pricing", "en")).toBe(true)
    expect(isCrossLocaleNavigation("/pricing", "en")).toBe(false)
    expect(isCrossLocaleNavigation("https://alook.ai/pricing", "zh-CN")).toBe(false)
    expect(isCrossLocaleNavigation("//cdn.alook.ai/x", "zh-CN")).toBe(false)
  })
})
