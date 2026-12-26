import { readBlogImageReferences } from "../src/lib/blog/source-grammar.mjs";
import { createHash } from "node:crypto";
import { renameSync, statSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import sharp from "sharp";

const DEFAULT_VARIANT_WIDTHS = [480, 720, 960];
const DEFAULT_WEBP_QUALITY = 82;
const ENCODE_PROFILE_VERSION = "v1";

function hasNonEmptyFile(filePath) {
    try {
        const stat = statSync(filePath);
        return stat.isFile() && stat.size > 0;
    } catch {
        return false;
    }
}

/**
 * @param {string} blogRoot
 * @param {{ widths?: number[]; quality?: number; extraSources?: string[] }} [options]
 * @returns {Promise<Record<string, { width: number; height: number; srcSet?: string }>>}
 */
export async function prepareBlogImages(
    blogRoot,
    { widths = DEFAULT_VARIANT_WIDTHS, quality = DEFAULT_WEBP_QUALITY, extraSources = [] } = {},
) {
    const sources = new Set(extraSources);
    const contentDir = resolve(blogRoot, "src/content");
    for (const file of (await readdir(contentDir)).filter((file) => file.endsWith(".mdx")).sort()) {
        const content = await readFile(resolve(contentDir, file), "utf8");
        for (const source of readBlogImageReferences(content)) sources.add(source);
    }
    const assets = {};
    const expectedFiles = new Set();
    const publicRoot = resolve(blogRoot, "public");
    const outputRoot = resolve(publicRoot, "blog/_generated");
    await mkdir(outputRoot, { recursive: true });
    for (const src of [...sources].sort()) {
        if (!src.startsWith("/blog/") || src.split("/").includes(".."))
            throw new Error(`Invalid Blog image: ${src}`);
        const buffer = await readFile(resolve(publicRoot, `.${src}`));
        const metadata = await sharp(buffer).metadata();
        const { width, height } = metadata.autoOrient ?? metadata;
        if (!width || !height)
            throw new Error(`Missing Blog image dimensions: ${src}`);
        const asset = { width, height };
        if (metadata.format !== "svg" && (!metadata.pages || metadata.pages === 1)) {
            const hash = createHash("sha256").update(buffer).update(`webp:${quality}:${ENCODE_PROFILE_VERSION}`).digest("hex").slice(0, 16);
            const variants = await Promise.all(
                widths.filter((size) => size < width).map(async (size) => {
                    const filename = `${hash}-${size}.webp`;
                    expectedFiles.add(filename);
                    const url = `/blog/_generated/${filename}`;
                    const outPath = resolve(publicRoot, `.${url}`);
                    if (!hasNonEmptyFile(outPath)) {
                        const tmpPath = `${outPath}.${process.pid}.tmp`;
                        try {
                            await sharp(buffer).autoOrient().resize({ width: size }).webp({ quality }).toFile(tmpPath);
                            renameSync(tmpPath, outPath);
                        } catch (error) {
                            await rm(tmpPath, { force: true }).catch(() => {});
                            throw error;
                        }
                    }
                    return `${url} ${size}w`;
                }),
            );
            if (variants.length)
                asset.srcSet = [...variants, `${src} ${width}w`].join(", ");
        }
        assets[src] = asset;
    }
    for (const entry of await readdir(outputRoot)) {
        if ((entry.endsWith(".webp") || entry.endsWith(".tmp")) && !expectedFiles.has(entry)) {
            await rm(resolve(outputRoot, entry), { force: true });
        }
    }
    const manifestPath = resolve(blogRoot, "src/lib/blog/image-assets.json");
    await mkdir(dirname(manifestPath), { recursive: true });
    const json = `{\n${Object.entries(assets).map(([src, value]) => `  ${JSON.stringify(src)}: ${JSON.stringify(value)}`).join(",\n")}\n}\n`;
    if (await readFile(manifestPath, "utf8").catch(() => "") !== json)
        await writeFile(manifestPath, json);
    return assets;
}
