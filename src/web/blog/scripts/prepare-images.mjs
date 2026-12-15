import { readBlogImageReferences } from "../src/lib/blog/source-grammar.mjs";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import sharp from "sharp";

const DEFAULT_VARIANT_WIDTHS = [480, 960];
const DEFAULT_WEBP_QUALITY = 85;
const ENCODE_PROFILE_VERSION = "v1";

function hasNonEmptyFile(filePath) {
    try {
        return statSync(filePath).size > 0;
    } catch {
        return false;
    }
}

export async function prepareBlogImages(
    blogRoot,
    { widths = DEFAULT_VARIANT_WIDTHS, quality = DEFAULT_WEBP_QUALITY } = {},
) {
    const sources = new Set();
    const contentDir = resolve(blogRoot, "src/content");
    for (const file of (await readdir(contentDir)).filter((file) => file.endsWith(".mdx")).sort()) {
        const content = await readFile(resolve(contentDir, file), "utf8");
        for (const source of readBlogImageReferences(content)) sources.add(source);
    }
    const assets = {};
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
                    const url = `/blog/_generated/${hash}-${size}.webp`;
                    const outPath = resolve(publicRoot, `.${url}`);
                    if (!hasNonEmptyFile(outPath)) {
                        await sharp(buffer).autoOrient().resize({ width: size }).webp({ quality }).toFile(outPath);
                    }
                    return `${url} ${size}w`;
                }),
            );
            if (variants.length)
                asset.srcSet = [...variants, `${src} ${width}w`].join(", ");
        }
        assets[src] = asset;
    }
    const manifestPath = resolve(blogRoot, "src/lib/blog/image-assets.json");
    await mkdir(dirname(manifestPath), { recursive: true });
    const json = `{\n${Object.entries(assets).map(([src, value]) => `  ${JSON.stringify(src)}: ${JSON.stringify(value)}`).join(",\n")}\n}\n`;
    if (await readFile(manifestPath, "utf8").catch(() => "") !== json)
        await writeFile(manifestPath, json);
    return assets;
}
