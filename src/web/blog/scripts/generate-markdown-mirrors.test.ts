import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  convertBlogMdxToMarkdown,
  stageBlogMarkdownMirrors,
} from "./generate-markdown-mirrors";

function stripFencedCodeBlocks(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, "");
}

describe("blog markdown mirror generator", () => {
  it("converts MDX metadata, diagrams, pre/code JSX literals, HTML tables, anchors, and preserves code fences", () => {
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

<a id="intro-anchor"></a>

Intro mentioning **Chat with \\{name\\}'s agent** and plain pipe A | B in <strong>label | tag</strong>.

<AlookDiagram
  ariaLabel="Four-layer wake flow"
  footer="Commits -> timeline -> threads"
  nodes={[
    { id: "wake", sublabel: "Commits -> timeline -> threads" },
  ]}
  edges={[{ from: "a", to: "b" }]}
/>

<pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}><code style={{ whiteSpace: "inherit" }}>{"Goal: ship clean mirrors\\nDone: zero leaked JSX"}</code></pre>

<div className="overflow-x-auto">
  <table>
    <thead>
      <tr><th>Tool</th><th>Scope</th></tr>
    </thead>
    <tbody>
      <tr><td><strong>Alook</strong></td><td>Shared rooms with <code>local</code> agents | teams</td></tr>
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
<summary>Does it keep FAQ text | cleanly?</summary>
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
    expect(md).not.toContain("<a id=");
    expect(md).toContain("Chat with {name}'s agent");
    expect(md).toContain("**label | tag**");
    expect(md).toContain("*[Diagram: Four-layer wake flow (Commits -> timeline -> threads)]*");
    expect(md).not.toContain("edges={");
    expect(md).toContain("```text\nGoal: ship clean mirrors\nDone: zero leaked JSX\n```");
    expect(md).not.toContain("<pre");
    expect(md).toContain("| Tool | Scope |");
    expect(md).toContain("| **Alook** | Shared rooms with `local` agents \\| teams |");
    expect(md).toContain("![Workflow architecture diagram](/blog/sample-post/desktop.svg)");
    expect(md).toContain('echo "keep \\{literal\\} inside code fence"');
    expect(md).toContain("### Does it keep FAQ text | cleanly?");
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

  it("decodes HTML entities in a single pass and strips nested script/style tags to a fixed point", () => {
    const sample = `
export const metadata = {
  slug: "security-edge",
  title: "Security Edge",
  date: "2026-12-16",
  author: "Alook Team",
  excerpt: "Entity and tag sanitization.",
  readingTime: "2 min read",
};

<st<style></style>yle>.hidden{display:none}</style>
<table>
  <tr><th>Case</th><th>Output</th></tr>
  <tr><td>Entity</td><td>&amp;lt;b&amp;gt;literal&amp;lt;/b&amp;gt;</td></tr>
  <tr><td>Nested</td><td><scr<script>ipt>alert(1)</script>clean</td></tr>
</table>
`;
    const result = convertBlogMdxToMarkdown(sample);
    expect(result).not.toBeNull();
    const md = result!.markdown;
    expect(md).toContain("| Entity | &lt;b&gt;literal&lt;/b&gt; |");
    expect(md).not.toContain("<b>literal</b>");
    expect(md).not.toContain("<script");
    expect(md).not.toContain("<style");
    expect(md).toContain("| Nested | alert(1)clean |");
  });

  it("generates clean .md mirrors for every published blog post and clears stale top-level .md files", () => {
    const blogDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const outDir = mkdtempSync(resolve(tmpdir(), "alook-blog-md-"));
    try {
      const targetDir = resolve(outDir, "assets/blog");
      const nestedDir = resolve(targetDir, "claude-code-memory");
      mkdirSync(nestedDir, { recursive: true });
      writeFileSync(resolve(targetDir, "obsolete-post.md"), "# stale\n", "utf-8");
      writeFileSync(resolve(nestedDir, "test-record.md"), "# keep nested\n", "utf-8");

      const count = stageBlogMarkdownMirrors(blogDir, outDir);
      expect(count).toBeGreaterThanOrEqual(40);
      expect(existsSync(resolve(targetDir, "obsolete-post.md"))).toBe(false);
      expect(existsSync(resolve(nestedDir, "test-record.md"))).toBe(true);

      const generatedFiles = readdirSync(targetDir).filter((file) => file.endsWith(".md")).sort();
      expect(generatedFiles).toHaveLength(count);

      let totalDiagrams = 0;
      for (const file of generatedFiles) {
        const md = readFileSync(resolve(targetDir, file), "utf-8");
        const prose = stripFencedCodeBlocks(md);
        const strippedInlineCode = prose.replace(/`[^`\n]+`/g, "");

        expect(md, `${file} leaked metadata export`).not.toContain("export const metadata");
        expect(md, `${file} leaked jsonLd export`).not.toContain("export const jsonLd");
        expect(strippedInlineCode, `${file} leaked style={{`).not.toContain("style={{");
        expect(strippedInlineCode, `${file} leaked JSX self-close />`).not.toMatch(/^\s*\/>\s*$/m);
        expect(strippedInlineCode, `${file} leaked raw HTML/JSX tag`).not.toMatch(
          /<\/?(?:AlookDiagram|BlogImageZoom|pre|code|table|tr|td|th|div|span|picture|source|img|details|summary|figcaption|figure|style|a)\b/i,
        );
        expect(strippedInlineCode, `${file} leaked JSX string literal \\n`).not.toContain('{"');

        totalDiagrams += (prose.match(/\*\[Diagram:/g) ?? []).length;
      }

      expect(totalDiagrams).toBeGreaterThanOrEqual(7);

      const memoryArchMd = readFileSync(
        resolve(targetDir, "team-agent-memory-architecture.md"),
        "utf-8",
      );
      expect(memoryArchMd).toContain("*[Diagram:");
      expect(memoryArchMd).not.toContain('id: "wake"');

      const codexMemoryMd = readFileSync(resolve(targetDir, "codex-memory.md"), "utf-8");
      expect(codexMemoryMd).toContain("```text\n");
      expect(codexMemoryMd).not.toContain("<pre");

      const cursorMd = readFileSync(resolve(targetDir, "cursor-agent-teams.md"), "utf-8");
      expect(cursorMd).toContain("# Cursor Agent Teams (Now Grok Build):");
      expect(cursorMd).toContain("Chat with {name}'s agent");
      expect(cursorMd).toContain("| Your work | Starting setup | What comes back |");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
