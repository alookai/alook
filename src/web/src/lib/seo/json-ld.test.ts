import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  buildBreadcrumbSchema,
  buildFaqSchema,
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
import AgentsMdGeneratorPage from "@/app/tools/agents-md-generator/page";
import { AGENTS_MD_GENERATOR_FAQS } from "@/lib/tools/agents-md-guide";

function extractJsonLdBlocks(html: string): unknown[] {
  const matches = html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g);
  return [...matches].map((match) => JSON.parse(match[1]));
}

describe("json-ld helpers and public page schemas", () => {
  it("escapes < in serializeJsonLd and builds BreadcrumbList/FAQPage shapes", () => {
    expect(serializeJsonLd({ text: "</script>" })).toBe('{"text":"\\u003c/script>"}');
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

  it("renders WebPage, BreadcrumbList, and 3-item FAQPage JSON-LD on SecurityPage", () => {
    const html = renderToStaticMarkup(SecurityPage());
    const blocks = extractJsonLdBlocks(html);
    expect(blocks).toHaveLength(1);
    const graph = (blocks[0] as { "@graph": Array<Record<string, unknown>> })["@graph"];
    expect(graph.map((node) => node["@type"])).toEqual([
      "WebPage",
      "BreadcrumbList",
      "FAQPage",
    ]);
    const faqNode = graph[2] as { mainEntity: Array<{ name: string }> };
    expect(faqNode.mainEntity).toHaveLength(3);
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
        { "@type": "ListItem", position: 2, name: "AGENTS.md Generator", item: "https://alook.ai/tools/agents-md-generator" },
      ],
    });
    const faqNode = graph[2] as { mainEntity: Array<{ name: string; acceptedAnswer: { text: string } }> };
    expect(faqNode.mainEntity).toHaveLength(AGENTS_MD_GENERATOR_FAQS.length);
    expect(faqNode.mainEntity.map((entry) => entry.name)).toEqual(
      AGENTS_MD_GENERATOR_FAQS.map((item) => item.question),
    );
  });
});
