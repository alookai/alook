import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { prepareBlogImages } from "./prepare-images.mjs";

describe("Blog image preparation", () => {
  it("reads actual dimensions, emits responsive files, and fails on missing sources", async () => {
    const root = await mkdtemp(join(tmpdir(), "blog-images-"));
    try {
      await mkdir(join(root, "src/content"), { recursive: true });
      await mkdir(join(root, "public/blog/example"), { recursive: true });
      await sharp({ create: { width: 1200, height: 800, channels: 3, background: "white" } }).png().toFile(join(root, "public/blog/example/hero.png"));
      await sharp({ create: { width: 800, height: 600, channels: 3, background: "white" } }).png().toFile(join(root, "public/blog/example/metadata.png"));
      await writeFile(join(root, "src/content/example.mdx"), 'export const metadata = { image: "/blog/example/metadata.png" };\n![Example](/blog/example/hero.png)');
      const assets = await prepareBlogImages(root);
      expect(assets["/blog/example/hero.png"]).toMatchObject({ width: 1200, height: 800 });
      expect(assets["/blog/example/metadata.png"]).toMatchObject({ width: 800, height: 600 });
      const srcSet = assets["/blog/example/hero.png"].srcSet!;
      const first = srcSet.split(" ")[0];
      expect((await sharp(await readFile(join(root, "public", first))).metadata()).width).toBe(480);
      expect(JSON.parse(await readFile(join(root, "src/lib/blog/image-assets.json"), "utf8"))).toEqual(assets);
      await writeFile(join(root, "src/content/example.mdx"), '![Missing](/blog/example/missing.png)');
      await expect(prepareBlogImages(root)).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("preserves SVG picture sources and rejects unsafe paths or dimensionless metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "blog-images-picture-"));
    try {
      await mkdir(join(root, "src/content"), { recursive: true });
      await mkdir(join(root, "public/blog/example"), { recursive: true });
      await writeFile(join(root, "public/blog/example/hero.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800"/>');
      await writeFile(join(root, "public/blog/example/fallback.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 400"/>');
      const source = join(root, "src/content/example.mdx");
      await writeFile(source, '<picture><source srcSet="/blog/example/hero.svg 1200w" /><img src="/blog/example/fallback.svg" alt="" /></picture>');
      expect(await prepareBlogImages(root)).toEqual({ "/blog/example/hero.svg": { width: 1200, height: 800 }, "/blog/example/fallback.svg": { width: 600, height: 400 } });
      const probe = vi.spyOn(sharp.prototype, "metadata").mockResolvedValueOnce({} as sharp.Metadata);
      await expect(prepareBlogImages(root)).rejects.toThrow("Missing Blog image dimensions");
      probe.mockRestore();
      await writeFile(source, '![Unsafe](/blog/../private.png)');
      await expect(prepareBlogImages(root)).rejects.toThrow("Invalid Blog image");
    } finally { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); }
  });

  it("skips re-encoding unchanged hashed variants and regenerates when source or encoding params change", async () => {
    const root = await mkdtemp(join(tmpdir(), "blog-images-cache-"));
    try {
      await mkdir(join(root, "src/content"), { recursive: true });
      await mkdir(join(root, "public/blog/example"), { recursive: true });
      const heroPath = join(root, "public/blog/example/hero.png");
      await sharp({ create: { width: 1200, height: 800, channels: 3, background: "white" } }).png().toFile(heroPath);
      await writeFile(join(root, "src/content/example.mdx"), '![Example](/blog/example/hero.png)');

      const toFileSpy = vi.spyOn(sharp.prototype, "toFile");
      const first = await prepareBlogImages(root);
      expect(toFileSpy).toHaveBeenCalledTimes(3);

      toFileSpy.mockClear();
      const second = await prepareBlogImages(root);
      expect(second).toEqual(first);
      expect(toFileSpy).not.toHaveBeenCalled();

      toFileSpy.mockClear();
      const higherQuality = await prepareBlogImages(root, { quality: 90 });
      expect(higherQuality["/blog/example/hero.png"].srcSet).not.toBe(first["/blog/example/hero.png"].srcSet);
      expect(toFileSpy).toHaveBeenCalledTimes(3);

      toFileSpy.mockClear();
      await sharp({ create: { width: 1200, height: 800, channels: 3, background: "black" } }).png().toFile(heroPath);
      toFileSpy.mockClear();
      const updatedSource = await prepareBlogImages(root);
      expect(updatedSource["/blog/example/hero.png"].srcSet).not.toBe(first["/blog/example/hero.png"].srcSet);
      expect(toFileSpy).toHaveBeenCalledTimes(3);
    } finally { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); }
  });

  it("writes webp variants atomically, regenerates deleted files, and prunes orphaned generated artifacts", async () => {
    const root = await mkdtemp(join(tmpdir(), "blog-images-prune-"));
    try {
      await mkdir(join(root, "src/content"), { recursive: true });
      await mkdir(join(root, "public/blog/example"), { recursive: true });
      const heroPath = join(root, "public/blog/example/hero.png");
      await sharp({ create: { width: 1200, height: 800, channels: 3, background: "white" } }).png().toFile(heroPath);
      await writeFile(join(root, "src/content/example.mdx"), '![Example](/blog/example/hero.png)');

      const generatedDir = join(root, "public/blog/_generated");
      const first = await prepareBlogImages(root);
      const variantRelPaths = first["/blog/example/hero.png"].srcSet!
        .split(", ")
        .map((entry) => entry.split(" ")[0])
        .filter((url) => url.startsWith("/blog/_generated/"));
      expect(variantRelPaths).toHaveLength(3);
      for (const rel of variantRelPaths) {
        const meta = await sharp(await readFile(join(root, "public", rel))).metadata();
        expect(meta.format).toBe("webp");
      }

      // Deleting one generated file forces regenerating only that file via atomic .tmp -> rename
      await rm(join(root, "public", variantRelPaths[0]!));
      const toFileSpy = vi.spyOn(sharp.prototype, "toFile");
      await prepareBlogImages(root);
      expect(toFileSpy).toHaveBeenCalledTimes(1);
      expect(String(toFileSpy.mock.calls[0]?.[0])).toMatch(/\.tmp$/);

      // Orphan .webp and leftover .tmp files are pruned cleanly
      await writeFile(join(generatedDir, "stale-orphan-480.webp"), "stale");
      await writeFile(join(generatedDir, "aborted-write.webp.99999.tmp"), "partial");
      await prepareBlogImages(root);
      const remaining = (await readdir(generatedDir)).sort();
      expect(remaining).toEqual(variantRelPaths.map((url) => url.split("/").pop()!).sort());
    } finally { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); }
  });

  it("regenerates empty variant files and does not accept directories as cached variants", async () => {
    const root = await mkdtemp(join(tmpdir(), "blog-images-stat-"));
    try {
      await mkdir(join(root, "src/content"), { recursive: true });
      await mkdir(join(root, "public/blog/example"), { recursive: true });
      const heroPath = join(root, "public/blog/example/hero.png");
      await sharp({ create: { width: 1200, height: 800, channels: 3, background: "white" } }).png().toFile(heroPath);
      await writeFile(join(root, "src/content/example.mdx"), '![Example](/blog/example/hero.png)');

      const first = await prepareBlogImages(root);
      const firstVariantRel = first["/blog/example/hero.png"].srcSet!
        .split(", ")
        .map((entry) => entry.split(" ")[0])
        .find((url) => url.startsWith("/blog/_generated/"))!;
      const firstVariantPath = join(root, "public", firstVariantRel);

      // 0-byte file must not count as cached and must be regenerated
      await writeFile(firstVariantPath, "");
      const toFileSpy = vi.spyOn(sharp.prototype, "toFile");
      await prepareBlogImages(root);
      expect(toFileSpy).toHaveBeenCalledTimes(1);
      expect((await sharp(await readFile(firstVariantPath)).metadata()).format).toBe("webp");

      // A directory at the variant path has stat.size > 0 on POSIX, but isFile() must reject it
      toFileSpy.mockClear();
      await rm(firstVariantPath);
      await mkdir(firstVariantPath);
      await expect(prepareBlogImages(root)).rejects.toThrow();
      expect(toFileSpy).toHaveBeenCalledTimes(1);
    } finally { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); }
  });

  it("generates [480, 720, 960] variants for extraSources outside MDX content", async () => {
    const root = await mkdtemp(join(tmpdir(), "blog-images-extra-"));
    try {
      await mkdir(join(root, "src/content"), { recursive: true });
      await mkdir(join(root, "public/blog/multiplayer-ai"), { recursive: true });
      await sharp({ create: { width: 1400, height: 900, channels: 3, background: "white" } })
        .png()
        .toFile(join(root, "public/blog/multiplayer-ai/alook-demo.png"));

      const assets = await prepareBlogImages(root, {
        extraSources: ["/blog/multiplayer-ai/alook-demo.png"],
      });
      const entry = assets["/blog/multiplayer-ai/alook-demo.png"];
      expect(entry).toMatchObject({ width: 1400, height: 900 });
      expect(entry?.srcSet).toContain(" 480w");
      expect(entry?.srcSet).toContain(" 720w");
      expect(entry?.srcSet).toContain(" 960w");
      expect(entry?.srcSet).toContain(" 1400w");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("keeps every published cover thumbnail variant within 480w (<= 60 KiB) and 720w (<= 120 KiB) byte budgets", { timeout: 30_000 }, async () => {
    const blogRoot = resolve(import.meta.dirname, "..");
    const assets = JSON.parse(
      await readFile(join(blogRoot, "src/lib/blog/image-assets.json"), "utf8"),
    ) as Record<string, { width: number; height: number; srcSet?: string }>;
    const contentFiles = (await readdir(join(blogRoot, "src/content"))).filter((f) => f.endsWith(".mdx"));
    const coverSources = new Set<string>(["/blog/multiplayer-ai/alook-demo.png"]);
    for (const file of contentFiles) {
      const mdx = await readFile(join(blogRoot, "src/content", file), "utf8");
      const match = mdx.match(/\bimage:\s*["'](\/blog\/[^"']+)["']/);
      if (match?.[1] && !match[1].endsWith(".svg")) coverSources.add(match[1]);
    }
    expect(coverSources.size).toBeGreaterThan(20);

    const max480Bytes = 60 * 1024;
    const max720Bytes = 120 * 1024;

    const variantByteSize = async (src: string, url: string, width: number): Promise<number> => {
      try {
        const st = await stat(join(blogRoot, "public", url));
        if (st.isFile() && st.size > 0) return st.size;
      } catch {
        // public/blog/_generated/ is gitignored; encode in memory during fresh CI runs
      }
      const buf = await sharp(join(blogRoot, "public", src))
        .resize({ width, withoutEnlargement: true })
        .webp({ quality: 82 })
        .toBuffer();
      return buf.length;
    };

    for (const src of coverSources) {
      const entry = assets[src];
      expect(entry, `Missing image-assets.json entry for cover ${src}`).toBeDefined();
      if (!entry) continue;
      if (entry.width > 480) {
        const match480 = entry.srcSet?.match(/(\/blog\/_generated\/[^\s]+)\s+480w/);
        expect(match480, `Cover ${src} must declare a 480w variant in image-assets.json`).toBeTruthy();
        const bytes480 = await variantByteSize(src, match480![1]!, 480);
        expect(bytes480, `Cover ${src} 480w variant (${(bytes480 / 1024).toFixed(1)} KiB) exceeds 60 KiB`).toBeLessThanOrEqual(max480Bytes);
      }
      if (entry.width > 720) {
        const match720 = entry.srcSet?.match(/(\/blog\/_generated\/[^\s]+)\s+720w/);
        expect(match720, `Cover ${src} must declare a 720w variant in image-assets.json`).toBeTruthy();
        const bytes720 = await variantByteSize(src, match720![1]!, 720);
        expect(bytes720, `Cover ${src} 720w variant (${(bytes720 / 1024).toFixed(1)} KiB) exceeds 120 KiB`).toBeLessThanOrEqual(max720Bytes);
      }
    }
  });

});
