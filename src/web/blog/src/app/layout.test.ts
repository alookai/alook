import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/runtime/analytics-consent", () => ({
  AnalyticsConsent: "analytics-consent",
}));

vi.mock("@/components/runtime/service-worker-registration", () => ({
  ServiceWorkerRegistration: "public-service-worker-registration",
}));

vi.mock("@/components/theme/theme-color-sync", () => ({
  ThemeColorSync: "theme-color-sync",
}));

vi.mock("@/components/theme/theme-provider", () => ({
  ThemeProvider: "theme-provider",
}));

vi.mock("@/app/fonts", () => ({
  caveat: { variable: "caveat" },
  dmMono: { variable: "dm-mono" },
  dmSans: { variable: "dm-sans" },
}));

const seo = vi.hoisted(() => ({
  metadata: { title: "Alook" },
  structuredData: [
    { "@context": "https://schema.org", "@type": "WebApplication", name: "Alook" },
    { "@context": "https://schema.org", "@type": "Organization", name: "Alook" },
  ],
  viewport: { width: "device-width" },
}));

vi.mock("@/lib/seo/site-metadata", () => ({
  siteMetadata: seo.metadata,
  siteStructuredData: seo.structuredData,
  siteViewport: seo.viewport,
}));

import BlogRootLayout, { metadata, viewport } from "./layout";

describe("BlogRootLayout", () => {
  it("mounts the shared root service worker registration on a direct Blog entry", () => {
    const layout = BlogRootLayout({ children: createElement("main", null, "Post") });
    const body = layout.props.children[1];
    expect(body.props.children.filter((child: { type: unknown }) => child.type === "public-service-worker-registration"))
      .toHaveLength(1);
  });

  it("renders the shared analytics consent control after blog content", () => {
    const child = createElement("main", null, "Post");
    const layout = BlogRootLayout({ children: child });

    expect(metadata).toBe(seo.metadata);
    expect(viewport).toBe(seo.viewport);
    expect(layout.type).toBe("html");

    const body = layout.props.children[1];
    const provider = body.props.children[1];

    expect(provider.type).toBe("theme-provider");
    expect(provider.props.children).toEqual([
      expect.objectContaining({ type: "theme-color-sync" }),
      child,
      expect.objectContaining({ type: "analytics-consent" }),
    ]);

    const scripts = body.props.children[0] as Array<{
      type: unknown;
      props: { type: string; dangerouslySetInnerHTML: { __html: string } };
    }>;
    expect(scripts).toHaveLength(2);
    const parsed = scripts.map((script) => {
      expect(script.type).toBe("script");
      expect(script.props.type).toBe("application/ld+json");
      return JSON.parse(script.props.dangerouslySetInnerHTML.__html) as Record<string, unknown>;
    });
    for (const entry of parsed) {
      expect(Array.isArray(entry)).toBe(false);
      expect(entry["@context"]).toBe("https://schema.org");
    }
    expect(parsed.map((entry) => entry["@type"])).toEqual(["WebApplication", "Organization"]);
  });
});
