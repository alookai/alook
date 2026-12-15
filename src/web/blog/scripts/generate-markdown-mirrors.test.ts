import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  convertBlogMdxToMarkdown,
  stageBlogMarkdownMirrors,
} from "./generate-markdown-mirrors";

describe("blog markdown mirror generator", () => {
  it("converts MDX metadata, HTML tables, picture alt text, details FAQ, and preserves code fences", () => {
    const sample = `
import { AlookDiagram } from "@blog/components/blog/alook-diagram";

export const metadata = {
  slug: "sample-post",
  title: "Sample Post Title",
  date: "2026-11-24",
  dateModified: "2026-12-15",
  author: "Alook Team",
  excerpt: "Clear summary for readers and LLMs.",
  readingTime: "5 min read",
};

export const jsonLd = {
  "@context": "https://schema.org",
  "@type": "FAQPage",
  mainEntity: [],
};

Intro mentioning **Chat with \\{name\\}'s agent**.

<div className="overflow-x-auto">
  <table>
    <thead>
      <tr><th>Tool</th><th>Scope</th></tr>
    </thead>
    <tbody>
      <tr><td><strong>Alook</strong></td><td>Shared rooms with <code>local</code> agents</td></tr>
    </tbody>
  </table>
</div>

<picture>
  <source media="(max-width: 640px)" srcSet="/blog/sample-post/mobile.svg" />
  <img src="/blog/sample-post/desktop.svg" alt="Workflow architecture diagram" />
</picture>

\`\`\`bash
echo "keep \\{literal\\} inside code fence"
\`\`\`

<details>
<summary>Does it keep FAQ text?</summary>
Yes, cleanly converted.
</details>
`;

    const result = convertBlogMdxToMarkdown(sample);
    expect(result).not.toBeNull();
    expect(result?.slug).toBe("sample-post");
    const md = result!.markdown;

    expect(md).toContain("# Sample Post Title");
    expect(md).toContain("> Clear summary for readers and LLMs.");
    expect(md).toContain("Canonical: https://alook.ai/blog/sample-post");
    expect(md).toContain("Updated: 2026-12-15");
    expect(md).not.toContain("export const metadata");
    expect(md).not.toContain("export const jsonLd");
    expect(md).not.toContain("import { AlookDiagram }");
    expect(md).toContain("Chat with {name}'s agent");
    expect(md).toContain("| Tool | Scope |");
    expect(md).toContain("| **Alook** | Shared rooms with `local` agents |");
    expect(md).toContain("![Workflow architecture diagram](/blog/sample-post/desktop.svg)");
    expect(md).toContain('echo "keep \\{literal\\} inside code fence"');
    expect(md).toContain("### Does it keep FAQ text?");
    expect(md).toContain("Yes, cleanly converted.");
  });

  it("skips draft posts", () => {
    const draft = `
export const metadata = {
  slug: "draft-post",
  title: "Draft",
  date: "2026-12-15",
  author: "Alook Team",
  excerpt: "Draft excerpt.",
  readingTime: "3 min read",
  draft: true,
};

Draft body.
`;
    expect(convertBlogMdxToMarkdown(draft)).toBeNull();
  });

  it("generates clean .md mirrors for all published blog posts", () => {
    const blogDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const outDir = mkdtempSync(resolve(tmpdir(), "alook-blog-md-"));
    try {
      const count = stageBlogMarkdownMirrors(blogDir, outDir);
      expect(count).toBeGreaterThanOrEqual(40);
      const cursorMd = readFileSync(resolve(outDir, "assets/blog/cursor-agent-teams.md"), "utf-8");
      expect(cursorMd).toContain("# Cursor Agent Teams (Now Grok Build):");
      expect(cursorMd).toContain("Chat with {name}'s agent");
      expect(cursorMd).not.toContain("export const jsonLd");
      expect(cursorMd).toContain("| Your work | Starting setup | What comes back |");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
