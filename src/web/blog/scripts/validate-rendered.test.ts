import { describe, expect, it, vi } from "vitest";
import { validateBlogBuild, validateRenderedPosts } from "./validate-rendered";
import { readBlogMetadata } from "../src/lib/blog/validate-assets";

const metadata = { slug: "example", title: "Example", date: "2026-10-09", author: "Alook Team", excerpt: "Example article", readingTime: "5 min read", image: "/blog/example/hero.webp" };
const assets = { "/blog/example/hero.webp": { width: 1200, height: 800 } };
const html = `<title>Example — Alook</title><meta name="description" content="Example article">
<link rel="canonical" href="https://alook.ai/blog/example">
<meta property="og:image" content="https://alook.ai/blog/example/hero.webp">
<meta property="og:image:width" content="1200"><meta property="og:image:height" content="800">
<h1>Example</h1><div class="blog-content"><h2 id="section">Section</h2><p>Actual body</p>
<img src="/blog/example/hero.webp" alt="" width="1200" height="800"><a href="#section">Section</a></div>
<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "BlogPosting", url: "https://alook.ai/blog/example", headline: "Example", datePublished: metadata.date, author: { name: metadata.author } })}</script>`;
const validate = (body = html) => validateRenderedPosts([{ metadata, html: body }], (src) => src in assets, assets);

describe("rendered article contract", () => {
  it("accepts a real body, matching metadata, an anchor and explicitly decorative alt", () => expect(validate()).toEqual([]));
  it.each([
    ["<h1>Example</h1>", "", "one H1"],
    ["<h1>Example</h1>", "<h1>Example</h1><h1>Duplicate</h1>", "one H1"],
    ["Example — Alook", "  ", "title"],
    ['content="Example article"', 'content=" "', "description"],
    ['href="https://alook.ai/blog/example"', 'href="https://alook.ai/blog/wrong"', "canonical"],
    ["<title>", '<meta name="robots" content="noindex"><title>', "noindex"],
    ['href="#section"', 'href="/blog/missing"', "missing article"],
    ['href="#section"', 'href="#missing"', "missing fragment"],
    ['width="1200"', 'width="1"', "image dimensions"],
    ['alt=""', "", "missing alt"],
    ['src="/blog/example/hero.webp"', 'src="/blog/example/missing.webp"', "missing image"],
    ['property="og:image:height" content="800"', 'property="og:image:height" content="630"', "OG dimensions"],
    ['"headline":"Example"', '"headline":"Wrong"', "BlogPosting"],
    ['{"@context":"https://schema.org","@type":"BlogPosting"', '{broken:"BlogPosting"', "invalid JSON-LD"],
    ['"@context":"https://schema.org",', "", 'missing string "@context"'],
    ['"@context":"https://schema.org"', '"@context":"   "', 'missing string "@context"'],
  ])("rejects mutation %s", (from, to, expected) => {
    expect(validate(html.replace(from, to)).join("\n")).toContain(expected);
  });
  it("rejects top-level JSON-LD arrays", () => {
    const arrayScript = `<script type="application/ld+json">${JSON.stringify([{ "@context": "https://schema.org", "@type": "FAQPage" }])}</script>`;
    expect(validate(html + arrayScript).join("\n")).toContain("top-level object, not an array");
  });
  it("accepts canonical redirects and index links while rejecting bad fragments and articles", () => {
    for (const href of ["/blog", "/blog/", "/blog/example/", "/blog/example/#section"]) {
      expect(validate(html.replace('href="#section"', `href="${href}"`))).toEqual([]);
    }
    expect(validateRenderedPosts([{ metadata, html: html.replace('href="#section"', 'href="/blog/old/#section"') }], (src) => src in assets, assets, { "/blog/old": "/blog/example" })).toEqual([]);
    expect(validate(html.replace('href="#section"', 'href="/blog/example/#missing"')).join()).toContain("missing fragment");
    expect(validate(html.replace('href="#section"', 'href="/blog/missing/"')).join()).toContain("missing article");
  });
  it("rejects duplicated canonical tags and missing responsive resources", () => {
    expect(validate(html + '<link rel="canonical" href="https://alook.ai/blog/example">').join()).toContain("canonical");
    expect(validate(html.replace('alt=""', 'alt="" srcset="/blog/_generated/missing.webp 480w"')).join()).toContain("responsive image");
  });
  it("rejects an explicitly blank seoTitle at source validation", () => {
    expect(readBlogMetadata('export const metadata = { seoTitle: "   " }', "example").errors.join()).toContain("seoTitle");
  });
});

const tutorialFixtures = vi.hoisted(() => ({ guides: [] as { slug: string; title: string }[] }));
vi.mock("../../src/lib/step-guides", () => ({ stepGuides: tutorialFixtures.guides }));

vi.mock("../src/lib/blog/topics", () => ({ blogTopics: [{ entries: [{ slug: "example" }] }] }));

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";

describe("Blog build gate", () => {
  it("checks the built article and discovery outputs, including draft leaks and OG PNGs", () => {
    const root = mkdtempSync(join(tmpdir(), "blog-build-gate-"));
    const put = (path: string, content: string | Buffer) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); };
    const source = (data: Record<string, unknown>) => `export const metadata = {${Object.entries(data).map(([key,value]) => `${key}: ${JSON.stringify(value)}`).join(",")}};`;
    const fakePng = Buffer.alloc(24);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(fakePng, 0);
    fakePng.writeUInt32BE(13, 8);
    fakePng.write("IHDR", 12, "ascii");
    fakePng.writeUInt32BE(1200, 16);
    fakePng.writeUInt32BE(630, 20);
    const assetTags =
      '<link rel="stylesheet" href="/blog-static/_next/static/chunks/app.css">' +
      '<script src="/blog-static/_next/static/chunks/app.js"></script>';
    const blogHtml = `${html}${assetTags}`;
    try {
      put("src/content/example.mdx", source(metadata));
      put("out/_next/static/chunks/app.css", "body{margin:0}");
      put("out/_next/static/chunks/app.js", "console.log('ok')");
      put("out/blog/example.html", blogHtml);
      put("out/og/blog/example", fakePng);
      put("out/404.html", "<html>404</html>");
      put("src/lib/blog/image-assets.json", JSON.stringify(assets));
      put("src/lib/blog/redirects.json", "[]");
      put("public/blog/example/hero.webp", "fixture resource");
      const { readingTime: _readingTime, image: _image, ...discoveryPost } = metadata;
      put("out/internal/blog-discovery", JSON.stringify({ version: 1, posts: [discoveryPost] }));
      put("out/blog/feed.xml", "<rss><channel><item><link>https://alook.ai/blog/example</link></item></channel></rss>");
      put("out/blog.html", `<a href="/blog/example">Example</a>${assetTags}`);
      put("out/usecases.html", `<h1>Use cases</h1>${assetTags}`);
      put("out/usecases/sample.html", `<h1>Sample use case</h1>${assetTags}`);
      put("out/tutorials.html", `<h1>Tutorials</h1>${assetTags}`);
      put("out/tutorials/sample.html", `<h1>Sample tutorial</h1>${assetTags}`);
      expect(() => validateBlogBuild(root)).not.toThrow();
      put("out/og/blog/example", "not-a-png");
      expect(() => validateBlogBuild(root)).toThrow("Invalid PNG signature");
      put("out/og/blog/example", fakePng);
      put("out/blog/example.html", blogHtml.replace("<h1>Example</h1>", ""));
      expect(() => validateBlogBuild(root)).toThrow("one H1");
      put("out/blog/example.html", blogHtml);
      put("out/blog.html", `<a href="/blog/draft">Draft</a>${assetTags}`);
      expect(() => validateBlogBuild(root)).toThrow("Blog index differs");
      const orgArray =
        '<script type="application/ld+json">' +
        '[{"@context":"https://schema.org","@type":"Organization"}]</script>';
      put("out/blog.html", `<a href="/blog/example">Example</a>${assetTags}${orgArray}`);
      expect(() => validateBlogBuild(root)).toThrow("top-level object, not an array");
      const orgNoCtx = '<script type="application/ld+json">{"@type":"Organization"}</script>';
      put("out/blog.html", `<a href="/blog/example">Example</a>${assetTags}${orgNoCtx}`);
      expect(() => validateBlogBuild(root)).toThrow('missing string "@context"');
      put("out/blog.html", `<a href="/blog/example">Example</a>${assetTags}`);
      put("out/blog/feed.xml", "<rss><channel></channel></rss>");
      expect(() => validateBlogBuild(root)).toThrow("RSS differs");
      put("out/blog/feed.xml", "<rss><channel><item><link>https://alook.ai/blog/example</link></item></channel></rss>");
      put("src/content/example.mdx", source({ ...metadata, tags: ["coding"] }));
      expect(() => validateBlogBuild(root)).not.toThrow();
      put("src/content/example.mdx", source(metadata));
      put("out/blog/example.html", blogHtml);
      put("src/content/draft.mdx", source({ ...metadata, slug: "draft", draft: true }));
      expect(() => validateBlogBuild(root)).not.toThrow();
      tutorialFixtures.guides.push({ slug: "two-agents", title: "Two agents" });
      put("out/tutorials.html", `<a href="/tutorials/two-agents">Two agents</a>${assetTags}`);
      const sections = ["one", "two", "three", "four"]
        .map((id) => `<section id="${id}"><h2>${id}</h2><p>${"Complete this step. ".repeat(10)}</p></section>`)
        .join("");
      const tutorial =
        `<title>Two agents</title><meta name="description" content="Connect two agents">` +
        `<meta property="og:image" content="https://alook.ai/og.png">` +
        `<link rel="canonical" href="https://alook.ai/tutorials/two-agents">${assetTags}` +
        `<article data-step-guide><h1>Two agents</h1>${sections}` +
        `<a href="/c">Open Alook</a></article><footer>Home</footer>`;
      put("out/tutorials/two-agents.html", tutorial);
      expect(() => validateBlogBuild(root)).not.toThrow();
      put("out/tutorials/two-agents.html", tutorial.replace("<footer>Home</footer>", ""));
      expect(() => validateBlogBuild(root)).toThrow("missing footer");
      put("out/tutorials/two-agents.html", tutorial + '<script type="application/ld+json">[{"@context":"https://schema.org","@type":"Organization"}]</script>');
      expect(() => validateBlogBuild(root)).toThrow("top-level object, not an array");
      put("out/tutorials/two-agents.html", tutorial);
      put("out/blog/draft.html", blogHtml);
      expect(() => validateBlogBuild(root)).toThrow("Draft was prerendered");
    } finally { tutorialFixtures.guides.length = 0; rmSync(root, { recursive: true, force: true }); }
  });
});
