import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { render, screen } from "@/test/react-dom-harness";
import type { BlogPost } from "@blog/lib/blog/types";
import BlogPage from "./(index)/page";
import BlogPostPage, { generateMetadata, generateStaticParams } from "./[slug]/page";

const loaders = vi.hoisted(() => ({ all: vi.fn(), one: vi.fn() }));
vi.mock("@blog/lib/blog/posts", () => ({ getAllPosts: loaders.all, getPostBySlug: loaders.one }));
vi.mock("next/link", () => ({
  default: ({ prefetch, ...props }: ComponentProps<"a"> & { prefetch?: boolean }) => (
    <a data-prefetch={prefetch === false ? "false" : undefined} {...props} />
  ),
}));
vi.mock("next/image", () => ({ default: ({ fill: _fill, preload: _preload, ...props }: ComponentProps<"img"> & { fill?: boolean; preload?: boolean }) => <img {...props} alt={props.alt ?? ""} /> }));
vi.mock("next/navigation", () => ({
  usePathname: () => window.location.pathname,
  useSearchParams: () => new URLSearchParams(window.location.search),
  notFound: () => { throw new Error("NEXT_HTTP_ERROR_FALLBACK;404"); },
}));
vi.mock("@blog/content/introducing-alook.mdx", () => ({
  default: () => <p>Shared rooms retain the team&apos;s context.</p>,
  jsonLd: [
    { "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: [] },
    { "@context": "https://schema.org", "@type": "FAQPage", mainEntity: [] },
  ],
}));
vi.mock("@blog/content/local-ai-agents.mdx", () => ({
  default: () => <p>Local agents work beside your tools.</p>,
  jsonLd: { "@context": "https://schema.org", "@type": "FAQPage", mainEntity: [] },
}));

const posts: BlogPost[] = [
  { slug: "introducing-alook", title: "Human-AI Collaboration Moves to the Group Chat", date: "2026-08-01", author: "Alook", excerpt: "A shared room for people and agents.", readingTime: "5 min read", image: "/blog/openclaw-alternatives/hero.webp" },
  { slug: "local-ai-agents", title: "Local AI agents", date: "2026-09-01", author: "Alook", excerpt: "Agents beside your tools.", readingTime: "4 min read", image: "/blog/hermes-agent-alternatives/hero.webp" },
];

beforeEach(() => {
  loaders.all.mockReset().mockResolvedValue(posts);
  loaders.one.mockReset().mockImplementation(async (slug: string) => posts.find(post => post.slug === slug));
  window.history.replaceState(null, "", "/blog");
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});

afterEach(() => { vi.unstubAllGlobals(); });

it("executes the actual index loader and renders ordered featured and recent links", async () => {
  const { container } = render(await BlogPage());
  const heading = screen.getByRole("heading", { level: 1, name: "Alook Blog" });
  expect(heading).toBeVisible();
  expect(heading.querySelector('[data-slot="hand-accent"]')?.textContent).toBe("Blog");
  expect(container.textContent).not.toMatch(/no credit card needed/i);
  const introWords = (container.querySelector("header p")?.textContent ?? "").trim().split(/\s+/).filter(Boolean);
  expect(introWords.length).toBeLessThanOrEqual(20);
  const featuredRegion = screen.getByRole("region", { name: "Featured article" });
  expect(featuredRegion).toHaveTextContent("Local AI agents");
  const featuredImg = featuredRegion.querySelector("img");
  expect(featuredImg).toHaveAttribute("loading", "eager");
  expect(featuredImg).toHaveAttribute("fetchpriority", "high");
  expect(featuredImg?.getAttribute("srcset")).toContain("480w");
  expect(featuredImg?.getAttribute("srcset")).toContain("720w");

  const headerImg = container.querySelector("header img");
  expect(headerImg).toHaveAttribute("loading", "eager");
  expect(headerImg?.getAttribute("srcset")).toContain("480w");
  expect(container.querySelector('img[src="/blog/multiplayer-ai/alook-demo.png"]')).toBeNull();

  expect(screen.getByRole("link", { name: "See team use cases" })).toHaveAttribute("data-prefetch", "false");
  for (const link of screen.getAllByRole("link", { name: /Human-AI Collaboration/ })) expect(link).toHaveAttribute("href", "/blog/introducing-alook");
});

it("renders the actual legal empty index after its loader completes", async () => {
  loaders.all.mockResolvedValueOnce([]);
  render(await BlogPage());
  expect(screen.getByText("New stories are on the way.")).toBeVisible();
  expect(screen.queryByRole("region", { name: "Featured article" })).toBeNull();
  expect(screen.getByText("No recent stories in this topic yet.")).toBeVisible();
});

it("renders article content with separate top-level JSON-LD object scripts", async () => {
  render(await BlogPostPage({ params: Promise.resolve({ slug: "introducing-alook" }) }));
  expect(screen.getByRole("heading", { level: 1, name: posts[0]!.title })).toBeVisible();
  expect(screen.getByText("Shared rooms retain the team's context.")).toBeVisible();
  const scripts = [...document.querySelectorAll('script[type="application/ld+json"]')];
  expect(scripts).toHaveLength(3);
  const parsed = scripts.map((script) => JSON.parse(script.textContent ?? "") as Record<string, unknown>);
  for (const item of parsed) {
    expect(Array.isArray(item)).toBe(false);
    expect(item["@context"]).toBe("https://schema.org");
  }
  expect(parsed.map((item) => item["@type"])).toEqual(["BlogPosting", "BreadcrumbList", "FAQPage"]);
});

it("uses canonical post metadata/static params and invokes actual not-found for an unknown slug", async () => {
  expect(await generateStaticParams()).toEqual(posts.map(({ slug }) => ({ slug })));
  expect(await generateMetadata({ params: Promise.resolve({ slug: "introducing-alook" }) })).toMatchObject({ title: posts[0]!.title, alternates: { canonical: "https://alook.ai/blog/introducing-alook" } });
  expect(await generateMetadata({ params: Promise.resolve({ slug: "missing" }) })).toEqual({});
  await expect(BlogPostPage({ params: Promise.resolve({ slug: "missing" }) })).rejects.toThrow("404");
});

it("ends an article with the upgraded Alook product CTA and next pillar", async () => {
  render(await BlogPostPage({ params: Promise.resolve({ slug: "local-ai-agents" }) }));
  expect(screen.queryByRole("heading", { name: "Keep exploring" })).not.toBeInTheDocument();
  expect(screen.getByTestId("blog-end-download-cta").getAttribute("href")).toMatch(/^\/download(?:#(?:macos|windows|linux))?$/);
  expect(screen.getByRole("link", { name: "Use Web" })).toHaveAttribute("href", "/sign-in?cta_placement=blog-end");
  const usecasesLink = screen.getByRole("link", { name: "See use cases" });
  expect(usecasesLink).toHaveAttribute("href", "/usecases");
  expect(usecasesLink).toHaveAttribute("data-prefetch", "false");
  expect(screen.getByRole("link", { name: "More blogs" })).toHaveAttribute("href", "/blog");
});
