import { describe, expect, it, vi } from "vitest";
import { buildPublicPageMetadata } from "./public-page-metadata";
import { SITE_OG_IMAGE, SITE_OG_IMAGE_URL } from "./site-metadata";

vi.mock("@/components/home/landing-page", () => ({ LandingPage: () => null }));
vi.mock("@/app/pricing/pricing-client", () => ({ default: () => null }));

import { metadata as home } from "@/app/(home)/page";
import { metadata as pricing } from "@/app/pricing/page";


const pages = [
  ["home", home, "https://alook.ai", "Alook | Multi-Agent Collaboration for Team and Friends"],
  ["pricing", pricing, "https://alook.ai/pricing", "Pricing — Free, Studio & House Plans — Alook"],
] as const;

describe("public page metadata", () => {
  it.each(pages)("keeps %s search and sharing metadata aligned", (_name, metadata, url, title) => {
    expect(metadata.title).toEqual({ absolute: title });
    expect(metadata.description).toEqual(expect.any(String));
    expect(metadata.description!.length).toBeGreaterThan(50);
    expect(metadata.alternates?.canonical).toBe(url);
    const prefixUrl = (prefix: string) =>
      url === "https://alook.ai"
        ? `https://alook.ai/${prefix}`
        : url.replace("https://alook.ai", `https://alook.ai/${prefix}`);
    expect(metadata.alternates?.languages).toEqual({
      en: url,
      "zh-Hans": prefixUrl("zh-cn"),
      "zh-Hant": prefixUrl("zh-tw"),
      ja: prefixUrl("ja"),
      ko: prefixUrl("ko"),
      "x-default": url,
    });
    expect(metadata.openGraph).toEqual({
      type: "website",
      siteName: "Alook",
      title,
      description: metadata.description,
      url,
      locale: "en_US",
      alternateLocale: ["zh_CN", "zh_TW", "ja_JP", "ko_KR"],
      images: [SITE_OG_IMAGE],
    });
    expect(metadata.twitter).toEqual({
      card: "summary_large_image",
      site: "@alook_ai",
      title,
      description: metadata.description,
      images: [SITE_OG_IMAGE_URL],
    });
  });

  it("preserves the approved homepage description", () => {
    expect(home.description).toBe(
      "Bring Claude Code and Codex agents into shared chats with Alook. Coordinate multi-agent workflows, share context, and review work with your team.",
    );

  });

  it("emits self-canonical, 6-way hreflang, and og:locale on Wave 1 localized routes while keeping English-only routes unlocalized", () => {
    const localizedPricing = buildPublicPageMetadata({
      title: "Pricing JA — Alook",
      description: "Localized pricing description",
      path: "/pricing",
      locale: "ja",
      alternateTypes: { "text/markdown": "/pricing.md" },
    });
    expect(localizedPricing.alternates?.canonical).toBe("https://alook.ai/ja/pricing");
    expect(localizedPricing.alternates?.languages).toEqual({
      en: "https://alook.ai/pricing",
      "zh-Hans": "https://alook.ai/zh-cn/pricing",
      "zh-Hant": "https://alook.ai/zh-tw/pricing",
      ja: "https://alook.ai/ja/pricing",
      ko: "https://alook.ai/ko/pricing",
      "x-default": "https://alook.ai/pricing",
    });
    expect(localizedPricing.alternates?.types).toEqual({ "text/markdown": "/pricing.md" });
    expect(localizedPricing.openGraph).toMatchObject({
      url: "https://alook.ai/ja/pricing",
      locale: "ja_JP",
      alternateLocale: ["en_US", "zh_CN", "zh_TW", "ko_KR"],
    });

    const englishOnly = buildPublicPageMetadata({
      title: "Example — Alook",
      description: "Example description",
      path: "/compare/alook-vs-slack",
      locale: "zh-CN",
      alternateTypes: { "text/markdown": "/compare/alook-vs-slack.md" },
    });
    expect(englishOnly.alternates?.canonical).toBe("https://alook.ai/compare/alook-vs-slack");
    expect(englishOnly.alternates?.languages).toBeUndefined();
    expect(englishOnly.openGraph).toMatchObject({
      url: "https://alook.ai/compare/alook-vs-slack",
    });
    expect((englishOnly.openGraph as Record<string, unknown>).locale).toBeUndefined();
    expect((englishOnly.openGraph as Record<string, unknown>).alternateLocale).toBeUndefined();
  });

  it("keeps nested public page canonical URLs under the site origin and preserves text/markdown alternate", () => {
    const metadata = buildPublicPageMetadata({
      title: "Example — Alook",
      description: "Example description",
      path: "/example/nested",
    });
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/example/nested");
    expect(metadata.alternates?.languages).toBeUndefined();
    expect(metadata.alternates?.types).toEqual({ "text/markdown": "/llms.txt" });
  });

  it("allows overriding the text/markdown alternate per page", () => {
    const metadata = buildPublicPageMetadata({
      title: "Example — Alook",
      description: "Example description",
      path: "/compare/alook-vs-slack",
      alternateTypes: { "text/markdown": "/compare/alook-vs-slack.md" },
    });
    expect(metadata.alternates?.types).toEqual({
      "text/markdown": "/compare/alook-vs-slack.md",
    });
  });
});
