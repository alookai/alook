import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
      expect(toFileSpy).toHaveBeenCalledTimes(2);

      toFileSpy.mockClear();
      const second = await prepareBlogImages(root);
      expect(second).toEqual(first);
      expect(toFileSpy).not.toHaveBeenCalled();

      toFileSpy.mockClear();
      const higherQuality = await prepareBlogImages(root, { quality: 90 });
      expect(higherQuality["/blog/example/hero.png"].srcSet).not.toBe(first["/blog/example/hero.png"].srcSet);
      expect(toFileSpy).toHaveBeenCalledTimes(2);

      toFileSpy.mockClear();
      await sharp({ create: { width: 1200, height: 800, channels: 3, background: "black" } }).png().toFile(heroPath);
      toFileSpy.mockClear();
      const updatedSource = await prepareBlogImages(root);
      expect(updatedSource["/blog/example/hero.png"].srcSet).not.toBe(first["/blog/example/hero.png"].srcSet);
      expect(toFileSpy).toHaveBeenCalledTimes(2);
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
      expect(variantRelPaths).toHaveLength(2);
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

});
