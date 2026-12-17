import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vitest";
import { createBlogMdxOptions } from "./mdx-options.mts";

interface MdastNode {
  type: string;
  children?: MdastNode[];
}

function countNodesByType(node: MdastNode, targetType: string): number {
  let count = node.type === targetType ? 1 : 0;
  for (const child of node.children ?? []) {
    count += countNodesByType(child, targetType);
  }
  return count;
}

describe("createBlogMdxOptions remark-gfm singleTilde policy", () => {
  it("configures remark-gfm with singleTilde: false so approximate prices never emit strikethrough", () => {
    const { remarkPlugins } = createBlogMdxOptions();
    const gfmEntry = remarkPlugins[0];
    expect(Array.isArray(gfmEntry)).toBe(true);
    if (!Array.isArray(gfmEntry)) return;

    expect(gfmEntry[0]).toMatch(/remark-gfm/);
    expect(gfmEntry[1]).toEqual({ singleTilde: false });

    const processor = unified().use(remarkParse).use(remarkGfm, gfmEntry[1] as { singleTilde: boolean });

    const priceTree = processor.parse("Pro (~$20/month), Max (~$40/month), or Ultra (~$200/month)") as MdastNode;
    expect(countNodesByType(priceTree, "delete")).toBe(0);

    const strikeTree = processor.parse("Keep ~~deprecated~~ strikethrough working.") as MdastNode;
    expect(countNodesByType(strikeTree, "delete")).toBe(1);

    for (const slug of ["openclaw-alternatives", "meta-muse-alternatives", "hermes-agent-alternatives"]) {
      const mdx = readFileSync(resolve(import.meta.dirname, `src/content/${slug}.mdx`), "utf8");
      const articleTree = processor.parse(mdx) as MdastNode;
      expect(countNodesByType(articleTree, "delete"), `${slug}.mdx should emit zero <del> nodes`).toBe(0);
    }
  });
});
