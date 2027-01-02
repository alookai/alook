import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  buildBreadcrumbSchema,
  buildFaqSchema,
  buildLocalizedHomeWebPageSchema,
  buildRootPillarSchema,
  serializeJsonLd,
} from "./json-ld";

vi.mock("@/app/pricing/pricing-client", () => ({ default: () => null }));
vi.mock("@/components/home/public-site-header", () => ({ PublicSiteHeader: () => null }));
vi.mock("@/components/home/landing-footer", () => ({ LandingFooter: () => null }));
vi.mock("@/components/layout/github-outbound-link", () => ({
  GithubOutboundLink: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

import ChangelogPage from "@/app/changelog/page";
import PricingPage from "@/app/pricing/page";
import { PRICING_FAQS } from "@/app/pricing/pricing-faqs";
import SecurityPage from "@/app/security/page";
import { SECURITY_FAQS } from "@/app/security/security-content";
import ToolsHubPage from "@/app/tools/page";
import AgentsMdGeneratorPage from "@/app/tools/agents-md-generator/page";
import AiAgentCostCalculatorPage from "@/app/tools/ai-agent-cost-calculator/page";
import ClaudeCodeSessionViewerPage from "@/app/tools/claude-code-session-viewer/page";
import McpConfigConverterPage from "@/app/tools/mcp-config-converter/page";
import SkillMdGeneratorPage from "@/app/tools/skill-md-generator/page";
import { AGENTS_MD_GENERATOR_FAQS } from "@/lib/tools/agents-md-guide";
import { MCP_CONVERTER_FAQS } from "@/lib/tools/mcp-config-guide";
import { COST_CALCULATOR_FAQS } from "@/lib/tools/ai-agent-cost-guide";
import { SESSION_VIEWER_FAQS } from "@/lib/tools/session-viewer-guide";
import { SKILL_MD_FAQS } from "@/lib/tools/skill-md-guide";

function extractJsonLdBlocks(html: string): unknown[] {
  const matches = html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g);
  return [...matches].map((match) => JSON.parse(match[1]));
}

describe("json-ld helpers and public page schemas", () => {
  it("escapes < in serializeJsonLd, rejects arrays or missing @context, and builds BreadcrumbList/FAQPage shapes", () => {
    expect(serializeJsonLd({ "@context": "https://schema.org", text: "</script>" })).toBe(
      '{"@context":"https://schema.org","text":"\\u003c/script>"}',
    );
    expect(() => serializeJsonLd([] as unknown as Parameters<typeof serializeJsonLd>[0])).toThrow(
      /top-level object, not an array/,
    );
    expect(() =>
      serializeJsonLd({ "@type": "WebPage" } as unknown as Parameters<typeof serializeJsonLd>[0]),
    ).toThrow(/@context/);
    expect(() => serializeJsonLd({ "@context": "   ", "@type": "WebPage" })).toThrow(/@context/);
    expect(
      buildBreadcrumbSchema([
        { name: "Home", item: "https://alook.ai/" },
        { name: "Pricing", item: "https://alook.ai/pricing" },
      ]),
    ).toEqual({
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Home", item: "https://alook.ai/" },
        { "@type": "ListItem", position: 2, name: "Pricing", item: "https://alook.ai/pricing" },
      ],
    });
    expect(buildFaqSchema([{ question: "Q1?", answer: "A1." }])).toEqual({
      "@type": "FAQPage",
      mainEntity: [
        {
          "@type": "Question",
          name: "Q1?",
          acceptedAnswer: { "@type": "Answer", text: "A1." },
        },
      ],
    });
    const pillarSchema = JSON.parse(
      buildRootPillarSchema({
        title: "Discord Alternative",
        description: "Calm servers for teams and AI agents.",
        path: "/discord-alternative",
        breadcrumbLabel: "Discord Alternative",
        dateModified: "2026-12-29",
      }),
    ) as { "@context": string; "@graph": Array<Record<string, unknown>> };
    expect(pillarSchema["@context"]).toBe("https://schema.org");
    expect(pillarSchema["@graph"][0]).toMatchObject({
      "@type": "WebPage",
      url: "https://alook.ai/discord-alternative",
      dateModified: "2026-12-29",
      isPartOf: { "@id": "https://alook.ai/#website" },
      about: { "@id": "https://alook.ai/#software" },
    });
    expect(pillarSchema["@graph"][1]).toMatchObject({
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Home", item: "https://alook.ai/" },
        { "@type": "ListItem", position: 2, name: "Discord Alternative", item: "https://alook.ai/discord-alternative" },
      ],
    });

    const jaPillarSchema = JSON.parse(
      buildRootPillarSchema({
        title: "Multiplayer AI",
        description: "Localized pillar description.",
        path: "/multiplayer-ai",
        breadcrumbLabel: "Multiplayer AI",
        dateModified: "2026-12-21",
        locale: "ja",
      }),
    ) as { "@graph": Array<Record<string, unknown>> };
    expect(jaPillarSchema["@graph"][0]).toMatchObject({
      "@type": "WebPage",
      url: "https://alook.ai/ja/multiplayer-ai",
      inLanguage: "ja",
      isPartOf: { "@id": "https://alook.ai/#website" },
      about: { "@id": "https://alook.ai/#software" },
    });
    expect(jaPillarSchema["@graph"][1]).toMatchObject({
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, item: "https://alook.ai/ja" },
        { "@type": "ListItem", position: 2, item: "https://alook.ai/ja/multiplayer-ai" },
      ],
    });

    const zhHomeSchema = JSON.parse(
      buildLocalizedHomeWebPageSchema({
        title: "Alook",
        description: "Localized home description.",
        locale: "zh-TW",
      }),
    ) as Record<string, unknown>;
    expect(zhHomeSchema).toMatchObject({
      "@type": "WebPage",
      url: "https://alook.ai/zh-tw",
      inLanguage: "zh-Hant",
      isPartOf: { "@id": "https://alook.ai/#website" },
      about: { "@id": "https://alook.ai/#software" },
    });
  });

  it("renders WebPage, BreadcrumbList, and 6-item FAQPage JSON-LD on PricingPage", () => {
    const html = renderToStaticMarkup(PricingPage());
    const blocks = extractJsonLdBlocks(html);
    expect(blocks).toHaveLength(1);
    const graph = (blocks[0] as { "@graph": Array<Record<string, unknown>> })["@graph"];
    expect(graph.map((node) => node["@type"])).toEqual([
      "WebPage",
      "BreadcrumbList",
      "FAQPage",
    ]);
    const faqNode = graph[2] as { mainEntity: Array<{ name: string; acceptedAnswer: { text: string } }> };
    expect(faqNode.mainEntity).toHaveLength(PRICING_FAQS.length);
    expect(faqNode.mainEntity.map((entry) => entry.name)).toEqual(
      PRICING_FAQS.map((item) => item.question),
    );
  });

  it("renders WebPage, BreadcrumbList, and 5-item FAQPage JSON-LD on SecurityPage", () => {
    const html = renderToStaticMarkup(SecurityPage());
    const blocks = extractJsonLdBlocks(html);
    expect(blocks).toHaveLength(1);
    const graph = (blocks[0] as { "@graph": Array<Record<string, unknown>> })["@graph"];
    expect(graph.map((node) => node["@type"])).toEqual([
      "WebPage",
      "BreadcrumbList",
      "FAQPage",
    ]);
    const faqNode = graph[2] as { mainEntity: Array<{ name: string; acceptedAnswer: { text: string } }> };
    expect(faqNode.mainEntity).toHaveLength(SECURITY_FAQS.length);
    expect(faqNode.mainEntity.map((entry) => entry.name)).toEqual(
      SECURITY_FAQS.map((item) => item.question),
    );
    expect(faqNode.mainEntity.map((entry) => entry.acceptedAnswer.text)).toEqual(
      SECURITY_FAQS.map((item) => item.answer),
    );
  });

  it("renders WebPage and BreadcrumbList JSON-LD on ChangelogPage", () => {
    const html = renderToStaticMarkup(ChangelogPage());
    const blocks = extractJsonLdBlocks(html);
    expect(blocks).toHaveLength(1);
    const graph = (blocks[0] as { "@graph": Array<Record<string, unknown>> })["@graph"];
    expect(graph.map((node) => node["@type"])).toEqual([
      "WebPage",
      "BreadcrumbList",
    ]);
    expect(graph[0]).toMatchObject({
      "@type": "WebPage",
      url: "https://alook.ai/changelog",
    });
  });

  it("renders WebApplication, BreadcrumbList, and 6-item FAQPage JSON-LD on AgentsMdGeneratorPage", () => {
    const html = renderToStaticMarkup(AgentsMdGeneratorPage());
    const blocks = extractJsonLdBlocks(html);
    expect(blocks).toHaveLength(1);
    const graph = (blocks[0] as { "@graph": Array<Record<string, unknown>> })["@graph"];
    expect(graph.map((node) => node["@type"])).toEqual([
      "WebApplication",
      "BreadcrumbList",
      "FAQPage",
    ]);
    expect(graph[0]).toMatchObject({
      "@type": "WebApplication",
      url: "https://alook.ai/tools/agents-md-generator",
      isAccessibleForFree: true,
      applicationCategory: "DeveloperApplication",
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    });
    expect(graph[1]).toMatchObject({
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Home", item: "https://alook.ai/" },
        { "@type": "ListItem", position: 2, name: "Tools", item: "https://alook.ai/tools" },
        { "@type": "ListItem", position: 3, name: "AGENTS.md Generator", item: "https://alook.ai/tools/agents-md-generator" },
      ],
    });
    const faqNode = graph[2] as { mainEntity: Array<{ name: string; acceptedAnswer: { text: string } }> };
    expect(faqNode.mainEntity).toHaveLength(AGENTS_MD_GENERATOR_FAQS.length);
    expect(faqNode.mainEntity.map((entry) => entry.name)).toEqual(
      AGENTS_MD_GENERATOR_FAQS.map((item) => item.question),
    );
  });

  it("renders CollectionPage and 2-level BreadcrumbList JSON-LD on ToolsHubPage", () => {
    const html = renderToStaticMarkup(ToolsHubPage());
    const blocks = extractJsonLdBlocks(html);
    expect(blocks).toHaveLength(1);
    const graph = (blocks[0] as { "@graph": Array<Record<string, unknown>> })["@graph"];
    expect(graph.map((node) => node["@type"])).toEqual(["CollectionPage", "BreadcrumbList"]);
    expect(graph[0]).toMatchObject({
      "@type": "CollectionPage",
      url: "https://alook.ai/tools",
    });
    expect(graph[1]).toMatchObject({
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Home", item: "https://alook.ai/" },
        { "@type": "ListItem", position: 2, name: "Tools", item: "https://alook.ai/tools" },
      ],
    });
  });

  it("renders WebApplication, 3-level BreadcrumbList, and 6-item FAQPage JSON-LD on ClaudeCodeSessionViewerPage", () => {
    const html = renderToStaticMarkup(ClaudeCodeSessionViewerPage());
    const blocks = extractJsonLdBlocks(html);
    expect(blocks).toHaveLength(1);
    const graph = (blocks[0] as { "@graph": Array<Record<string, unknown>> })["@graph"];
    expect(graph.map((node) => node["@type"])).toEqual([
      "WebApplication",
      "BreadcrumbList",
      "FAQPage",
    ]);
    expect(graph[0]).toMatchObject({
      "@type": "WebApplication",
      url: "https://alook.ai/tools/claude-code-session-viewer",
      isAccessibleForFree: true,
      applicationCategory: "DeveloperApplication",
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
    });
    expect(graph[1]).toMatchObject({
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Home", item: "https://alook.ai/" },
        { "@type": "ListItem", position: 2, name: "Tools", item: "https://alook.ai/tools" },
        {
          "@type": "ListItem",
          position: 3,
          name: "Claude Code Session Viewer",
          item: "https://alook.ai/tools/claude-code-session-viewer",
        },
      ],
    });
    const faqNode = graph[2] as { mainEntity: Array<{ name: string; acceptedAnswer: { text: string } }> };
    expect(faqNode.mainEntity).toHaveLength(SESSION_VIEWER_FAQS.length);
    expect(faqNode.mainEntity.map((entry) => entry.name)).toEqual(
      SESSION_VIEWER_FAQS.map((item) => item.question),
    );
  });

  it("renders WebApplication, 3-level BreadcrumbList, and 6-item FAQPage JSON-LD on McpConfigConverterPage and SkillMdGeneratorPage", () => {
    const mcpGraph = (extractJsonLdBlocks(renderToStaticMarkup(McpConfigConverterPage()))[0] as { "@graph": Array<Record<string, unknown>> })["@graph"];
    expect(mcpGraph.map((n) => n["@type"])).toEqual(["WebApplication", "BreadcrumbList", "FAQPage"]);
    expect(mcpGraph[0]).toMatchObject({ "@type": "WebApplication", url: "https://alook.ai/tools/mcp-config-converter" });
    expect((mcpGraph[1] as { itemListElement: unknown[] }).itemListElement).toHaveLength(3);
    expect((mcpGraph[2] as { mainEntity: unknown[] }).mainEntity).toHaveLength(MCP_CONVERTER_FAQS.length);

    const skillGraph = (extractJsonLdBlocks(renderToStaticMarkup(SkillMdGeneratorPage()))[0] as { "@graph": Array<Record<string, unknown>> })["@graph"];
    expect(skillGraph.map((n) => n["@type"])).toEqual(["WebApplication", "BreadcrumbList", "FAQPage"]);
    expect(skillGraph[0]).toMatchObject({ "@type": "WebApplication", url: "https://alook.ai/tools/skill-md-generator" });
    expect((skillGraph[1] as { itemListElement: unknown[] }).itemListElement).toHaveLength(3);
    expect((skillGraph[2] as { mainEntity: unknown[] }).mainEntity).toHaveLength(SKILL_MD_FAQS.length);

    const costGraph = (extractJsonLdBlocks(renderToStaticMarkup(AiAgentCostCalculatorPage()))[0] as { "@graph": Array<Record<string, unknown>> })["@graph"];
    expect(costGraph.map((n) => n["@type"])).toEqual(["WebApplication", "BreadcrumbList", "FAQPage"]);
    expect(costGraph[0]).toMatchObject({ "@type": "WebApplication", url: "https://alook.ai/tools/ai-agent-cost-calculator" });
    expect((costGraph[1] as { itemListElement: unknown[] }).itemListElement).toHaveLength(3);
    expect((costGraph[2] as { mainEntity: unknown[] }).mainEntity).toHaveLength(COST_CALCULATOR_FAQS.length);
  });
});
