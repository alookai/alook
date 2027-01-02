import type { MetadataRoute } from "next";
import type { BlogDiscoveryManifestV1 } from "./blog-discovery-manifest";
import { AGENT_RUNTIME_PAGES } from "./agents";
import { LATEST_CHANGELOG_DATE } from "./changelog";
import { COMPARE_PAGES } from "./compare";
import {
	PUBLIC_LOCALES,
	buildWave1HreflangAlternates,
	isLocalizedWave1Path,
	localizePublicUrl,
} from "./i18n/public-routes";
import { stepGuides } from "./step-guides";
import { useCases } from "./usecases";

const SITE_URL = "https://alook.ai";
const PILLAR_PAGE_LASTMOD = "2026-12-21";
const GEO_BATCH1_PILLAR_LASTMOD = "2026-12-29";
const MULTIPLAYER_AI_LASTMOD = "2027-01-01";
const CHATGPT_GROUP_CHAT_LASTMOD = "2027-01-02";

export function buildRootSitemap(manifest: BlogDiscoveryManifestV1 | null): MetadataRoute.Sitemap {
	const compareEntries: MetadataRoute.Sitemap = COMPARE_PAGES.map((page) => ({
		url: `${SITE_URL}/compare/${page.slug}`,
		lastModified: page.reviewedDate,
		changeFrequency: "monthly",
		priority: 0.7,
	}));
	const agentEntries: MetadataRoute.Sitemap = AGENT_RUNTIME_PAGES.map((agent) => ({
		url: `${SITE_URL}/agents/${agent.slug}`,
		changeFrequency: "monthly",
		priority: 0.7,
	}));
	const posts = manifest?.posts ?? [];
	const blogEntries: MetadataRoute.Sitemap = posts.map((post) => ({
		url: `${SITE_URL}/blog/${post.slug}`,
		lastModified: post.dateModified ?? post.date,
		changeFrequency: "monthly",
		priority: 0.6,
	}));
	const latestBlogModification = posts.reduce<string | undefined>((latest, post) => {
		const modified = post.dateModified ?? post.date;
		return !latest || modified > latest ? modified : latest;
	}, undefined);

	const baseEntries: MetadataRoute.Sitemap = [
		{ url: SITE_URL, changeFrequency: "weekly", priority: 1 },
		{ url: `${SITE_URL}/solutions`, changeFrequency: "weekly", priority: 0.85 },
		{
			url: `${SITE_URL}/discord-alternative`,
			lastModified: GEO_BATCH1_PILLAR_LASTMOD,
			changeFrequency: "weekly",
			priority: 0.9,
		},
		{ url: `${SITE_URL}/multiplayer-ai`, lastModified: MULTIPLAYER_AI_LASTMOD, changeFrequency: "weekly", priority: 0.9 },
		{
			url: `${SITE_URL}/chatgpt-group-chat`,
			lastModified: CHATGPT_GROUP_CHAT_LASTMOD,
			changeFrequency: "weekly",
			priority: 0.9,
		},
		{ url: `${SITE_URL}/claude-group-chat`, lastModified: PILLAR_PAGE_LASTMOD, changeFrequency: "weekly", priority: 0.9 },
		{
			url: `${SITE_URL}/ai-team-chat`,
			lastModified: GEO_BATCH1_PILLAR_LASTMOD,
			changeFrequency: "weekly",
			priority: 0.9,
		},
		{
			url: `${SITE_URL}/slack-alternative`,
			lastModified: GEO_BATCH1_PILLAR_LASTMOD,
			changeFrequency: "weekly",
			priority: 0.9,
		},
		{ url: `${SITE_URL}/download`, changeFrequency: "weekly", priority: 0.8 },
		{ url: `${SITE_URL}/pricing`, changeFrequency: "monthly", priority: 0.8 },
		{ url: `${SITE_URL}/security`, changeFrequency: "monthly", priority: 0.7 },
		{ url: `${SITE_URL}/changelog`, lastModified: LATEST_CHANGELOG_DATE, changeFrequency: "weekly", priority: 0.7 },
		{ url: `${SITE_URL}/tools`, changeFrequency: "weekly", priority: 0.8 },
		{ url: `${SITE_URL}/tools/agent-rules-converter`, changeFrequency: "weekly", priority: 0.8 },
		{ url: `${SITE_URL}/tools/agents-md-generator`, changeFrequency: "weekly", priority: 0.8 },
		{ url: `${SITE_URL}/tools/ai-agent-cost-calculator`, changeFrequency: "weekly", priority: 0.8 },
		{ url: `${SITE_URL}/tools/claude-code-guardrails-builder`, changeFrequency: "weekly", priority: 0.8 },
		{ url: `${SITE_URL}/tools/claude-code-session-viewer`, changeFrequency: "weekly", priority: 0.8 },
		{ url: `${SITE_URL}/tools/claude-context-window-calculator`, changeFrequency: "weekly", priority: 0.8 },
		{ url: `${SITE_URL}/tools/codex-config-generator`, changeFrequency: "weekly", priority: 0.8 },
		{ url: `${SITE_URL}/tools/mcp-config-converter`, changeFrequency: "weekly", priority: 0.8 },
		{ url: `${SITE_URL}/tools/opencode-config-generator`, changeFrequency: "weekly", priority: 0.8 },
		{ url: `${SITE_URL}/tools/skill-md-generator`, changeFrequency: "weekly", priority: 0.8 },
		{ url: `${SITE_URL}/compare`, changeFrequency: "weekly", priority: 0.8 },
		...compareEntries,
		{ url: `${SITE_URL}/agents`, changeFrequency: "weekly", priority: 0.8 },
		...agentEntries,
		...(manifest
			? [{
				url: `${SITE_URL}/blog`,
				...(latestBlogModification ? { lastModified: latestBlogModification } : {}),
				changeFrequency: "weekly" as const,
				priority: 0.8,
			}]
			: []),
		...(manifest ? [{ url: `${SITE_URL}/tutorials`, changeFrequency: "weekly" as const, priority: 0.6 }] : []),
		...(manifest ? stepGuides.map((guide) => ({ url: `${SITE_URL}/tutorials/${guide.slug}`, changeFrequency: "monthly" as const, priority: 0.6 })) : []),
		...(manifest ? [{ url: `${SITE_URL}/usecases`, changeFrequency: "weekly" as const, priority: 0.6 }] : []),
		...(manifest ? useCases.map((useCase) => ({ url: `${SITE_URL}/usecases/${useCase.slug}`, changeFrequency: "monthly" as const, priority: 0.6 })) : []),
		...blogEntries,
		{ url: `${SITE_URL}/contact`, changeFrequency: "monthly", priority: 0.5 },
		{ url: `${SITE_URL}/privacy`, changeFrequency: "yearly", priority: 0.3 },
		{ url: `${SITE_URL}/terms`, changeFrequency: "yearly", priority: 0.3 },
		{ url: `${SITE_URL}/dpa`, changeFrequency: "yearly", priority: 0.3 },
	];

	return baseEntries.flatMap((entry): MetadataRoute.Sitemap => {
		const basePath = entry.url === SITE_URL ? "/" : entry.url.slice(SITE_URL.length);
		if (!isLocalizedWave1Path(basePath)) return [entry];
		const languages = buildWave1HreflangAlternates(basePath, SITE_URL);
		return PUBLIC_LOCALES.map((locale) => ({
			...entry,
			url: localizePublicUrl(basePath, locale, SITE_URL),
			alternates: { languages },
		}));
	});
}

function escapeXml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

export function serializeRootSitemap(entries: MetadataRoute.Sitemap): string {
	const urls = entries.map((entry) => {
		const lastModified = entry.lastModified instanceof Date
			? entry.lastModified.toISOString()
			: entry.lastModified;
		const alternateLinks = Object.entries(entry.alternates?.languages ?? {}).map(
			([hreflang, href]) =>
				`    <xhtml:link rel="alternate" hreflang="${escapeXml(hreflang)}" href="${escapeXml(String(href))}"/>`,
		);
		return [
			"  <url>",
			`    <loc>${escapeXml(entry.url)}</loc>`,
			...alternateLinks,
			...(lastModified ? [`    <lastmod>${escapeXml(lastModified)}</lastmod>`] : []),
			...(entry.changeFrequency ? [`    <changefreq>${entry.changeFrequency}</changefreq>`] : []),
			...(entry.priority !== undefined ? [`    <priority>${entry.priority}</priority>`] : []),
			"  </url>",
		].join("\n");
	});
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
		...urls,
		"</urlset>",
		"",
	].join("\n");
}
