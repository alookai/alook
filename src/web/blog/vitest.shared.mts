import path from "node:path"
import mdx from "@mdx-js/rollup"
import { defineConfig, mergeConfig } from "vitest/config"
import shared from "../../../vitest.shared.mts"
import { createParaglideVirtualPlugin } from "../scripts/paraglide-virtual-plugin.mjs"
import { blogMdxOptions } from "./mdx-options.mts"

async function plugins(entries: (string | [string, ...unknown[]])[]) {
  return Promise.all(entries.map(async (entry) => {
    const [specifier, ...options] = typeof entry === "string" ? [entry] : entry
    const { default: plugin } = await import(String(specifier))
    return options.length ? [plugin, ...options] : plugin
  }))
}

export async function blogTestConfig() {
  const compiler = mdx({
    ...blogMdxOptions,
    remarkPlugins: await plugins(blogMdxOptions.remarkPlugins),
    rehypePlugins: await plugins(blogMdxOptions.rehypePlugins),
  })
  return mergeConfig(shared, defineConfig({
    root: import.meta.dirname,
    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "../src"),
        "@blog": path.resolve(import.meta.dirname, "src"),
        "#blog-build-id": path.resolve(import.meta.dirname, "../src/test-runtime/blog-build-id-stub.ts"),
        "#blog-discovery-manifest": path.resolve(import.meta.dirname, "../src/test-runtime/blog-discovery-manifest-stub.ts"),
        "#blog-og-routes": path.resolve(import.meta.dirname, "../src/test-runtime/blog-og-routes-stub.ts"),
      },
    },
    plugins: [
      createParaglideVirtualPlugin(path.resolve(import.meta.dirname, "..")),
      {
        ...compiler,
        transform: {
          filter: { id: { exclude: /[?&]raw(?:[&=]|$)/ } },
          handler: compiler.transform,
        },
      },
    ],
    test: { testTimeout: 30_000, hookTimeout: 30_000 },
  }))
}
