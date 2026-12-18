import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vitest";
import {
  BLOG_CODE_DARK_BG,
  BLOG_CODE_LIGHT_BG,
  TECHNOSTALGIA_DARK_SHIKI_THEME,
  TECHNOSTALGIA_LIGHT_SHIKI_THEME,
  createBlogMdxOptions,
} from "./mdx-options.mts";

const OPAQUE_HEX_RE = /^#[0-9a-fA-F]{6}$/;

function relativeLuminance(hex: string): number {
	const raw = hex.slice(1);
	const channels = [0, 2, 4].map((offset) => {
		const srgb = Number.parseInt(raw.slice(offset, offset + 2), 16) / 255;
		return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(foregroundHex: string, backgroundHex: string): number {
	const fg = relativeLuminance(foregroundHex);
	const bg = relativeLuminance(backgroundHex);
	return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
}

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

describe("createBlogMdxOptions Shiki themes WCAG AA contrast", () => {
  it("uses opaque Technostalgia light and dark themes with >= 4.5:1 contrast against #EFE7D8 and #161A24", () => {
    const { rehypePlugins } = createBlogMdxOptions();
    const prettyCodeEntry = rehypePlugins.find(
      (entry) => Array.isArray(entry) && entry[0] === "rehype-pretty-code",
    );
    expect(Array.isArray(prettyCodeEntry)).toBe(true);
    if (!Array.isArray(prettyCodeEntry)) return;

    const options = prettyCodeEntry[1] as {
      theme: {
        light: typeof TECHNOSTALGIA_LIGHT_SHIKI_THEME;
        dark: typeof TECHNOSTALGIA_DARK_SHIKI_THEME;
      };
      keepBackground: boolean;
    };
    expect(options.keepBackground).toBe(false);

    const themes = [
      {
        theme: options.theme.light,
        expectedName: "technostalgia-light",
        expectedType: "light",
        bg: BLOG_CODE_LIGHT_BG,
      },
      {
        theme: options.theme.dark,
        expectedName: "technostalgia-dark",
        expectedType: "dark",
        bg: BLOG_CODE_DARK_BG,
      },
    ] as const;

    for (const { theme, expectedName, expectedType, bg } of themes) {
      expect(theme.name).toBe(expectedName);
      expect(theme.type).toBe(expectedType);
      expect(theme.bg).toBe(bg);

      const colorsToCheck: Array<{ label: string; hex: string }> = [
        { label: "fg", hex: theme.fg },
        { label: "editor.foreground", hex: theme.colors["editor.foreground"] ?? "" },
        ...theme.tokenColors
          .filter((rule) => rule.settings.foreground !== undefined)
          .map((rule) => ({
            label: Array.isArray(rule.scope) ? rule.scope.join(", ") : rule.scope,
            hex: rule.settings.foreground!,
          })),
      ];

      expect(colorsToCheck.length).toBeGreaterThan(10);
      for (const { label, hex } of colorsToCheck) {
        expect(hex, `${expectedName} ${label} must be an opaque 6-digit hex color`).toMatch(OPAQUE_HEX_RE);
        expect(
          contrastRatio(hex, bg),
          `${expectedName} ${label} (${hex}) contrast against ${bg} must be >= 4.5:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
