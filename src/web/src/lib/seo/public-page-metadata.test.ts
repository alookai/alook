import { describe, expect, it, vi } from "vitest";
import { buildPublicPageMetadata } from "./public-page-metadata";
import { SITE_OG_IMAGE, SITE_OG_IMAGE_URL } from "./site-metadata";

vi.mock("@/components/home/landing-page", () => ({ LandingPage: () => null }));
vi.mock("@/app/pricing/pricing-client", () => ({ default: () => null }));

import { metadata as home } from "@/app/(home)/page";
import { metadata as pricing } from "@/app/pricing/page";


const pages = [
  ["home", home, "https://cojoin.app", "cojoin.app | Multi-Agent Collaboration for Team and Friends", "@alook_ai"],
  ["pricing", pricing, "https://cojoin.app/pricing", "Pricing — cojoin.app", undefined],
] as const;

describe("public page metadata", () => {
  it.each(pages)("keeps %s search and sharing metadata aligned", (_name, metadata, url, title, twitterSite) => {
    expect(metadata.title).toEqual({ absolute: title });
    expect(metadata.description).toEqual(expect.any(String));
    expect(metadata.description!.length).toBeGreaterThan(50);
    expect(metadata.alternates?.canonical).toBe(url);
    expect(metadata.openGraph).toEqual({
      type: "website",
      siteName: "cojoin.app",
      title,
      description: metadata.description,
      url,
      images: [SITE_OG_IMAGE],
    });
    expect(metadata.twitter).toEqual({
      card: "summary_large_image",
      site: twitterSite,
      title,
      description: metadata.description,
      images: [SITE_OG_IMAGE_URL],
    });
  });

  it("preserves the approved homepage description", () => {
    expect(home.description).toBe(
      "Bring Claude Code and Codex agents into shared chats with cojoin.app. Coordinate multi-agent workflows, share context, and review work with your team.",
    );

  });

  it("keeps nested public page canonical URLs under the site origin", () => {
    const metadata = buildPublicPageMetadata({
      title: "Example — cojoin.app",
      description: "Example description",
      path: "/example/nested",
    });
    expect(metadata.alternates?.canonical).toBe("https://cojoin.app/example/nested");
  });
});
