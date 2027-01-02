import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAMPAIGN_PILLAR_CONTENT } from "@/components/home/campaign-pillar-content";
import { AGENT_RUNTIME_PAGES } from "./agents";
import { LATEST_CHANGELOG_DATE } from "./changelog";
import { COMPARE_PAGES } from "./compare";
import { LOCALIZED_PUBLIC_LOCALES, WAVE1_LOCALIZED_PATHS, localizePublicUrl } from "./i18n/public-routes";
import { stepGuides } from "./step-guides";
import { useCases } from "./usecases";
import { buildRootSitemap, serializeRootSitemap } from "./root-sitemap";
import type { BlogDiscoveryManifestV1 } from "./blog-discovery-manifest";

const manifest: BlogDiscoveryManifestV1 = { version: 1, posts: [
  {
    slug: "revised",
    title: "Revised",
    date: "2026-06-08",
    dateModified: "2026-07-23",
    author: "Alook Team",
    excerpt: "Revised excerpt.",
  },
  {
    slug: "published",
    title: "Published",
    date: "2026-07-01",
    author: "Gus",
    excerpt: "Published excerpt.",
  },
] };

describe("sitemap", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("lists only indexable public routes", async () => {
    const entries = buildRootSitemap(manifest);
    const urls = entries.map((entry) => entry.url);

    expect(urls).toContain("https://alook.ai");
    expect(urls).toContain("https://alook.ai/solutions");
    expect(urls).toContain("https://alook.ai/discord-alternative");
    expect(urls).toContain("https://alook.ai/multiplayer-ai");
    expect(urls).toContain("https://alook.ai/chatgpt-group-chat");
    expect(urls).toContain("https://alook.ai/claude-group-chat");
    expect(urls).toContain("https://alook.ai/ai-team-chat");
    expect(urls).toContain("https://alook.ai/slack-alternative");
    expect(urls).not.toContain("https://alook.ai/templates");
    expect(urls.some((url) => url.startsWith("https://alook.ai/templates/"))).toBe(false);
    expect(urls).toContain("https://alook.ai/pricing");
    expect(urls).toContain("https://alook.ai/security");
    expect(urls).toContain("https://alook.ai/changelog");
    expect(urls).toContain("https://alook.ai/tools");
    expect(urls).toContain("https://alook.ai/tools/agent-rules-converter");
    expect(urls).toContain("https://alook.ai/tools/agents-md-generator");
    expect(urls).toContain("https://alook.ai/tools/ai-agent-cost-calculator");
    expect(urls).toContain("https://alook.ai/tools/claude-code-guardrails-builder");
    expect(urls).toContain("https://alook.ai/tools/claude-code-session-viewer");
    expect(urls).toContain("https://alook.ai/tools/claude-context-window-calculator");
    expect(urls).toContain("https://alook.ai/tools/codex-config-generator");
    expect(urls).toContain("https://alook.ai/tools/mcp-config-converter");
    expect(urls).toContain("https://alook.ai/tools/opencode-config-generator");
    expect(urls).toContain("https://alook.ai/tools/skill-md-generator");
    expect(urls).toContain("https://alook.ai/download");
    expect(urls).toContain("https://alook.ai/compare");
    expect(urls.filter(url => url.startsWith("https://alook.ai/compare/"))).toEqual(COMPARE_PAGES.map(page => `https://alook.ai/compare/${page.slug}`));
    expect(urls).toContain("https://alook.ai/agents");
    expect(urls.filter(url => url.startsWith("https://alook.ai/agents/"))).toEqual(AGENT_RUNTIME_PAGES.map(agent => `https://alook.ai/agents/${agent.slug}`));
    expect(urls).not.toContain("https://alook.ai/pricing-concept");
    expect(urls).toContain("https://alook.ai/blog");
    expect(urls).not.toContain("https://alook.ai/guides");
    expect(urls).toContain("https://alook.ai/tutorials");
    expect(urls.filter(url => url.startsWith("https://alook.ai/tutorials/"))).toEqual(stepGuides.map(guide => `https://alook.ai/tutorials/${guide.slug}`));
    expect(urls).toContain("https://alook.ai/usecases");
    expect(urls.filter(url => url.startsWith("https://alook.ai/usecases/"))).toEqual(useCases.map(useCase => `https://alook.ai/usecases/${useCase.slug}`));
    expect(urls).toContain("https://alook.ai/privacy");
    expect(urls).toContain("https://alook.ai/terms");
    expect(urls).toContain("https://alook.ai/dpa");
    expect(urls).toContain("https://alook.ai/blog/revised");
    expect(urls).not.toContain("https://alook.ai/sign-in");
    expect(urls).not.toContain("https://alook.ai/llms.txt");
    expect(urls.every((url) => !url.endsWith(".md"))).toBe(true);
  });

  it("uses content metadata for stable blog modification dates", async () => {
    vi.setSystemTime("2026-08-19T00:00:00Z");
    const first = buildRootSitemap(manifest);
    vi.setSystemTime("2027-01-01T00:00:00Z");
    const second = buildRootSitemap(manifest);

    expect(second).toEqual(first);
    expect(first.find((entry) => entry.url.endsWith("/blog/revised")))
      .toHaveProperty("lastModified", "2026-07-23");
    expect(first.find((entry) => entry.url.endsWith("/blog/published")))
      .toHaveProperty("lastModified", "2026-07-01");
    expect(first.find((entry) => entry.url === "https://alook.ai/blog"))
      .toHaveProperty("lastModified", "2026-07-23");
  });

  it("omits unverifiable modification dates from static routes", async () => {
    const entries = buildRootSitemap(manifest);
    const datedUrls = new Set([
      "https://alook.ai/discord-alternative",
      "https://alook.ai/multiplayer-ai",
      "https://alook.ai/chatgpt-group-chat",
      "https://alook.ai/claude-group-chat",
      "https://alook.ai/ai-team-chat",
      "https://alook.ai/slack-alternative",
      ...LOCALIZED_PUBLIC_LOCALES.flatMap((locale) => [
        localizePublicUrl("/discord-alternative", locale),
        localizePublicUrl("/multiplayer-ai", locale),
        localizePublicUrl("/chatgpt-group-chat", locale),
        localizePublicUrl("/claude-group-chat", locale),
        localizePublicUrl("/ai-team-chat", locale),
        localizePublicUrl("/slack-alternative", locale),
      ]),
      "https://alook.ai/changelog",
      "https://alook.ai/blog",
      "https://alook.ai/blog/revised",
      "https://alook.ai/blog/published",
      ...COMPARE_PAGES.map((page) => `https://alook.ai/compare/${page.slug}`),
    ]);

    expect(entries.find((entry) => entry.url === "https://alook.ai/changelog"))
      .toHaveProperty("lastModified", LATEST_CHANGELOG_DATE);
    for (const [pillarUrl, expectedDate] of [
      ["https://alook.ai/discord-alternative", "2026-12-29"],
      ["https://alook.ai/multiplayer-ai", CAMPAIGN_PILLAR_CONTENT["multiplayer-ai"].lastModified],
      ["https://alook.ai/chatgpt-group-chat", CAMPAIGN_PILLAR_CONTENT["chatgpt-group-chat"].lastModified],
      ["https://alook.ai/claude-group-chat", "2026-12-21"],
      ["https://alook.ai/ai-team-chat", "2026-12-29"],
      ["https://alook.ai/slack-alternative", "2026-12-29"],
    ] as const) {
      expect(entries.find((entry) => entry.url === pillarUrl))
        .toHaveProperty("lastModified", expectedDate);
    }

    for (const entry of entries) {
      if (!datedUrls.has(entry.url)) {
        expect(entry).not.toHaveProperty("lastModified");
      }
    }
  });

  it("expands exactly Wave 1 routes across 4 locales with 6-way xhtml:link alternates and never localizes EN-only routes", () => {
    const entries = buildRootSitemap(manifest);
    const urls = entries.map((entry) => entry.url);
    const localizedUrls = urls.filter((url) =>
      /^https:\/\/alook\.ai\/(?:zh-cn|zh-tw|ja|ko)(?:\/|$)/.test(url),
    );
    expect(localizedUrls).toHaveLength(WAVE1_LOCALIZED_PATHS.length * LOCALIZED_PUBLIC_LOCALES.length);
    for (const basePath of WAVE1_LOCALIZED_PATHS) {
      for (const locale of LOCALIZED_PUBLIC_LOCALES) {
        const expectedUrl = localizePublicUrl(basePath, locale);
        const match = entries.find((entry) => entry.url === expectedUrl);
        expect(match, expectedUrl).toBeDefined();
        expect(Object.keys(match!.alternates?.languages ?? {})).toEqual([
          "en",
          "zh-Hans",
          "zh-Hant",
          "ja",
          "ko",
          "x-default",
        ]);
      }
    }
    for (const forbidden of [
      "https://alook.ai/zh-cn/compare",
      "https://alook.ai/ja/tools",
      "https://alook.ai/ko/agents",
      "https://alook.ai/zh-tw/blog",
      "https://alook.ai/zh-cn/changelog",
      "https://alook.ai/zh-cn/privacy",
    ]) {
      expect(urls).not.toContain(forbidden);
    }
    expect(entries.find((e) => e.url === "https://alook.ai/compare")?.alternates).toBeUndefined();
    expect(entries.find((e) => e.url === "https://alook.ai/blog")?.alternates).toBeUndefined();

    const xml = serializeRootSitemap(entries);
    expect(xml).toContain(
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
    );
    expect(xml).toContain(
      '<xhtml:link rel="alternate" hreflang="zh-Hans" href="https://alook.ai/zh-cn/pricing"/>',
    );
    expect(xml).toContain(
      '<xhtml:link rel="alternate" hreflang="x-default" href="https://alook.ai/pricing"/>',
    );
    expect(xml.indexOf("https://alook.ai/agents")).toBeLessThan(xml.indexOf("https://alook.ai/blog"));
    expect(xml).toContain("<lastmod>2026-07-23</lastmod>");
  });

  it("omits Blog URLs for the explicit self-host mode", () => {
    const urls = buildRootSitemap(null).map((entry) => entry.url);

    expect(urls).not.toContain("https://alook.ai/blog");
    expect(urls).toContain("https://alook.ai/privacy");
    expect(urls).toContain("https://alook.ai/terms");
    expect(urls).toContain("https://alook.ai/dpa");
  });

	it("includes an undated Blog index for an empty discovery manifest", () => {
		const blog = buildRootSitemap({ version: 1, posts: [] })
			.find((entry) => entry.url === "https://alook.ai/blog");

		expect(blog).toEqual({
			url: "https://alook.ai/blog",
			changeFrequency: "weekly",
			priority: 0.8,
		});
	});

	it("serializes Date values and omits absent optional tags", () => {
		const xml = serializeRootSitemap([{
			url: "https://alook.ai/a&b",
			lastModified: new Date("2026-08-31T00:00:00.000Z"),
		}]);

		expect(xml).toContain("<loc>https://alook.ai/a&amp;b</loc>");
		expect(xml).toContain("<lastmod>2026-08-31T00:00:00.000Z</lastmod>");
		expect(xml).not.toContain("<changefreq>");
		expect(xml).not.toContain("<priority>");
	});
});
