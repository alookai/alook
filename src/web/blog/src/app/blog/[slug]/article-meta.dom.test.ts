import { statSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import type { BlogPost } from "@blog/lib/blog/posts";
import { render } from "@/test/react-dom-harness";
import { BlogPostByline, buildBlogPostMetadata } from "./article-meta";



const post: BlogPost = {
  slug: "multiple-ai-agents-edit-same-repository",
  image: "/blog/multiple-ai-agents-edit-same-repository/hero.webp",
  title: "Visible article title",
  seoTitle: "Search article title",
  date: "2026-08-20",
  dateModified: "2026-09-01",
  author: "Alook",
  excerpt: "Article excerpt",
  readingTime: "5 min read",
};

describe("article metadata", () => {
  it("preserves templated article titles and adds descriptive OG image alt", () => {
    const metadata = buildBlogPostMetadata(post);

    expect(metadata.title).toBe("Search article title");
    expect(metadata.alternates).toEqual({
      canonical: "https://alook.ai/blog/multiple-ai-agents-edit-same-repository",
      types: { "text/markdown": "/blog/multiple-ai-agents-edit-same-repository.md" },
    });
    expect(metadata.openGraph).toMatchObject({
      siteName: "Alook",
      type: "article",
      publishedTime: "2026-08-20",
      modifiedTime: "2026-09-01",
      images: [
        {
          url: "/blog/multiple-ai-agents-edit-same-repository/hero.webp",
          width: 1536,
          height: 1024,
          alt: "Search article title",
        },
      ],
    });
  });

  it("uses the generated OG route dimensions without a custom image", () => {
    expect(buildBlogPostMetadata({ ...post, image: undefined }).openGraph).toMatchObject({ images: [{ url: "/og/blog/multiple-ai-agents-edit-same-repository", width: 1200, height: 630 }] });
    expect(() => buildBlogPostMetadata({ ...post, image: "/blog/missing.webp" })).toThrow("Unprepared");
  });

  it("omits revision metadata and copy when the post has not been revised", () => {
    const unmodifiedPost = { ...post };
    delete unmodifiedPost.dateModified;

    const metadata = buildBlogPostMetadata(unmodifiedPost);
    expect(metadata.openGraph).not.toHaveProperty("modifiedTime");

    const rendered = render(createElement(BlogPostByline, { post: unmodifiedPost }));
    const times = rendered.container.querySelectorAll("time");
    expect(times).toHaveLength(1);
    expect(times[0]).toHaveAttribute("datetime", "2026-08-20");
    expect(times[0]).toHaveTextContent("August 20, 2026");
    expect(rendered.container).not.toHaveTextContent("Updated");
  });

  it.each(["America/Los_Angeles", "Pacific/Honolulu"])(
    "renders semantic dates on the authored calendar day in %s",
    (timeZone) => {
      const previousTimeZone = process.env.TZ;
      process.env.TZ = timeZone;

      try {
        const rendered = render(createElement(BlogPostByline, { post }));
        const times = rendered.container.querySelectorAll("time");
        expect(Array.from(times, (time) => time.dateTime)).toEqual([
          "2026-08-20",
          "2026-09-01",
        ]);
        expect(Array.from(times, (time) => time.textContent)).toEqual([
          "August 20, 2026",
          "Updated September 1, 2026",
        ]);
      } finally {
        if (previousTimeZone === undefined) {
          delete process.env.TZ;
        } else {
          process.env.TZ = previousTimeZone;
        }
      }
    },
  );

  it("renders Gus's decorative circular avatar with explicit dimensions and white backdrop", () => {
    const rendered = render(createElement(BlogPostByline, { post: { ...post, author: " Gus " } }));
    const img = rendered.container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img).toHaveAttribute("src", "/blog/authors/gus.webp");
    expect(img).toHaveAttribute("alt", "");
    expect(img).toHaveAttribute("width", "24");
    expect(img).toHaveAttribute("height", "24");
    expect(img).toHaveAttribute("decoding", "async");
    expect(img).toHaveClass("size-6", "rounded-full", "object-cover", "bg-white", "ring-1", "ring-border/70");
    expect(rendered.container).toHaveTextContent("Gus");
  });

  it.each(["Alook Team", "Alook"])(
    "renders the Alook mascot avatar for %s without a white backdrop",
    (author) => {
      const rendered = render(createElement(BlogPostByline, { post: { ...post, author } }));
      const img = rendered.container.querySelector("img");
      expect(img).not.toBeNull();
      expect(img).toHaveAttribute("src", "/blog/authors/alook-team.webp");
      expect(img).toHaveAttribute("alt", "");
      expect(img).toHaveAttribute("width", "24");
      expect(img).toHaveAttribute("height", "24");
      expect(img).toHaveAttribute("decoding", "async");
      expect(img).toHaveClass("size-6", "rounded-full", "object-cover", "ring-1", "ring-border/40");
      expect(img).not.toHaveClass("bg-white");
      expect(rendered.container).toHaveTextContent(author);
    },
  );

  it.each(["Guest Author", "constructor"])(
    "renders text only without an image for unmapped author %s",
    (author) => {
      const rendered = render(createElement(BlogPostByline, { post: { ...post, author } }));
      expect(rendered.container.querySelector("img")).toBeNull();
      expect(rendered.container).toHaveTextContent(author);
    },
  );

  it("ships static author avatar WebP assets under 5 KiB each", () => {
    const blogPublicDir = resolve(import.meta.dirname, "../../../../public");
    for (const relPath of ["blog/authors/gus.webp", "blog/authors/alook-team.webp"]) {
      const size = statSync(resolve(blogPublicDir, relPath)).size;
      expect(size).toBeGreaterThan(0);
      expect(size).toBeLessThanOrEqual(5 * 1024);
    }
  });
});
