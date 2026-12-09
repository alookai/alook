import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export type BlogMdxOptions = {
  remarkPlugins: string[]
  rehypePlugins: Array<string | [string, ...unknown[]]>
}

export function createBlogMdxOptions(imageManifestHash?: string): BlogMdxOptions {
	const imagePluginPath = path.resolve(import.meta.dirname, "rehype-blog-images.mjs");
	const imagePlugin: string | [string, ...unknown[]] = imageManifestHash
		? [imagePluginPath, { manifestHash: imageManifestHash }]
		: imagePluginPath;
	return {
		remarkPlugins: [require.resolve("remark-gfm")],
		rehypePlugins: [
			imagePlugin,
			"rehype-slug",
			["rehype-autolink-headings", { behavior: "wrap" }],
			["rehype-external-links", { target: "_blank", rel: ["noopener", "noreferrer"] }],
			["rehype-pretty-code", { theme: { light: "vitesse-light", dark: "vitesse-dark" }, keepBackground: false }],
		],
	};
}

export const blogMdxOptions: BlogMdxOptions = createBlogMdxOptions();
