import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readStaticBlogMetadata } from "../src/lib/blog/source-grammar.mjs";

const SITE_URL = "https://alook.ai";

const HTML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
};

function decodeHtmlEntities(text: string): string {
  return text.replace(
    /&(?:amp|lt|gt|quot|#39|apos|nbsp);/g,
    (entity) => HTML_ENTITIES[entity] ?? entity,
  );
}

function stripHtmlTags(text: string): string {
  let out = text;
  let prev: string;
  do {
    prev = out;
    out = out.replace(/<[^<>]+>/g, "");
  } while (out !== prev);
  return out;
}

function stripStyleBlocks(text: string): string {
  let out = text;
  let prev: string;
  do {
    prev = out;
    out = out.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "");
  } while (out !== prev);
  return out;
}

function stripExportStatement(content: string, exportName: string): string {
  const pattern = new RegExp(`^export\\s+const\\s+${exportName}\\s*=`, "m");
  const match = pattern.exec(content);
  if (!match) return content;

  const start = match.index;
  let i = start + match[0].length;
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let seenContainer = false;
  let quote: string | null = null;

  while (i < content.length) {
    const ch = content[i];
    if (quote) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      seenContainer = true;
    } else if (ch === "}") {
      braceDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
      seenContainer = true;
    } else if (ch === "]") {
      bracketDepth -= 1;
    } else if (ch === "(") {
      parenDepth += 1;
      seenContainer = true;
    } else if (ch === ")") {
      parenDepth -= 1;
    }

    if (seenContainer && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
      i += 1;
      while (i < content.length && /[ \t;]/.test(content[i])) i += 1;
      if (content[i] === "\r") i += 1;
      if (content[i] === "\n") i += 1;
      return `${content.slice(0, start)}${content.slice(i)}`;
    }
    i += 1;
  }

  return content;
}

function replaceSelfClosingJsxTag(
  content: string,
  tagName: string,
  replacer: (tag: string) => string,
): string {
  const needle = `<${tagName}`;
  let out = "";
  let cursor = 0;

  while (cursor < content.length) {
    const start = content.indexOf(needle, cursor);
    if (start === -1) {
      out += content.slice(cursor);
      break;
    }
    const nextChar = content[start + needle.length];
    if (nextChar && !/[\s/>]/.test(nextChar)) {
      out += content.slice(cursor, start + needle.length);
      cursor = start + needle.length;
      continue;
    }

    let i = start + needle.length;
    let braceDepth = 0;
    let quote: string | null = null;
    let end = -1;

    while (i < content.length) {
      const ch = content[i];
      if (quote) {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === "{") {
        braceDepth += 1;
      } else if (ch === "}") {
        if (braceDepth > 0) braceDepth -= 1;
      } else if (braceDepth === 0 && ch === "/" && content[i + 1] === ">") {
        end = i + 2;
        break;
      } else if (braceDepth === 0 && ch === ">") {
        end = i + 1;
        break;
      }
      i += 1;
    }

    if (end === -1) {
      out += content.slice(cursor);
      break;
    }

    out += content.slice(cursor, start);
    out += replacer(content.slice(start, end));
    cursor = end;
  }

  return out;
}

function decodeJsxCodeBody(rawInner: string): string {
  const trimmed = rawInner.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const expr = trimmed.slice(1, -1).trim();
    if (expr.startsWith('"') && expr.endsWith('"')) {
      try {
        const parsed: unknown = JSON.parse(expr);
        if (typeof parsed === "string") return parsed;
      } catch {
        // Fall back to entity decoding when expression is not a JSON string literal.
      }
    }
  }
  return decodeHtmlEntities(rawInner).trim();
}

function convertPreCodeBlocks(chunk: string): string {
  return chunk.replace(
    /<pre\b[^>]*>\s*<code\b[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi,
    (_m, inner: string) => {
      const decoded = decodeJsxCodeBody(inner).replace(/\r\n/g, "\n").trimEnd();
      return `\n\`\`\`text\n${decoded}\n\`\`\`\n`;
    },
  );
}

function cleanInlineHtml(fragment: string, escapePipes: boolean = false): string {
  let text = fragment
    .replace(/<br\s*\/?>/gi, " ")
    .replace(
      /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
      (_m, href: string, inner: string) => {
        const label = cleanInlineHtml(inner, false).trim();
        return label ? `[${label}](${href})` : href;
      },
    )
    .replace(/<a\b[^>]*>\s*<\/a>/gi, "")
    .replace(
      /<strong\b[^>]*>([\s\S]*?)<\/strong>/gi,
      (_m, inner: string) => `**${cleanInlineHtml(inner, false).trim()}**`,
    )
    .replace(
      /<em\b[^>]*>([\s\S]*?)<\/em>/gi,
      (_m, inner: string) => `*${cleanInlineHtml(inner, false).trim()}*`,
    )
    .replace(
      /<code\b[^>]*>([\s\S]*?)<\/code>/gi,
      (_m, inner: string) => `\`${decodeHtmlEntities(inner).trim()}\``,
    );

  text = decodeHtmlEntities(stripHtmlTags(text)).replace(/\s+/g, " ").trim();
  return escapePipes ? text.replaceAll("|", "\\|") : text;
}

function convertHtmlTableToMarkdown(tableHtml: string): string {
  const rowMatches = [...tableHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
  const rows: string[][] = [];

  for (const rowMatch of rowMatches) {
    const cellMatches = [...rowMatch[1].matchAll(/<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi)];
    if (cellMatches.length === 0) continue;
    rows.push(cellMatches.map((cell) => cleanInlineHtml(cell[1], true)));
  }

  if (rows.length === 0) return "";
  const colCount = Math.max(...rows.map((row) => row.length));
  const normalize = (row: string[]) =>
    Array.from({ length: colCount }, (_unused, idx) => row[idx] ?? "");

  const header = normalize(rows[0]);
  const separator = Array.from({ length: colCount }, () => "---");
  const body = rows.slice(1).map(normalize);

  return [
    "",
    `| ${header.join(" | ")} |`,
    `| ${separator.join(" | ")} |`,
    ...body.map((row) => `| ${row.join(" | ")} |`),
    "",
  ].join("\n");
}

function extractAttr(tag: string, attr: string): string {
  const match = new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
  return decodeHtmlEntities((match?.[1] ?? match?.[2] ?? "").trim());
}

function convertNonCodeMdx(chunk: string): string {
  let out = chunk;

  out = stripStyleBlocks(out);

  out = replaceSelfClosingJsxTag(out, "AlookDiagram", (tag) => {
    const label =
      extractAttr(tag, "ariaLabel") ||
      extractAttr(tag, "title") ||
      extractAttr(tag, "alt") ||
      extractAttr(tag, "caption");
    const footer = extractAttr(tag, "footer");
    if (!label && !footer) return "";
    if (label && footer) return `\n*[Diagram: ${label} (${footer})]*\n`;
    return `\n*[Diagram: ${label || footer}]*\n`;
  });

  out = out.replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, (tableHtml) =>
    convertHtmlTableToMarkdown(tableHtml),
  );

  out = out.replace(/<picture\b[^>]*>([\s\S]*?)<\/picture>/gi, (_m, inner: string) => {
    const imgMatch = /<img\b[^>]*>/i.exec(inner);
    if (!imgMatch) return "";
    const alt = extractAttr(imgMatch[0], "alt");
    const src = extractAttr(imgMatch[0], "src");
    return src ? `\n![${alt}](${src})\n` : "";
  });

  out = out.replace(/<img\b[^>]*>/gi, (imgTag) => {
    const alt = extractAttr(imgTag, "alt");
    const src = extractAttr(imgTag, "src");
    return src ? `![${alt}](${src})` : "";
  });

  out = out.replace(
    /<details\b[^>]*>\s*<summary\b[^>]*>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/gi,
    (_m, summary: string, body: string) => `\n### ${cleanInlineHtml(summary)}\n\n${body.trim()}\n`,
  );

  out = out.replace(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/gi, (_m, inner: string) => {
    const caption = cleanInlineHtml(inner);
    return caption ? `\n*${caption}*\n` : "";
  });

  out = out.replace(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi, (_m, inner: string) => `\n### ${cleanInlineHtml(inner)}\n`);
  out = out.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
    const label = cleanInlineHtml(inner);
    return label ? `[${label}](${href})` : href;
  });
  out = out.replace(/<a\b[^>]*>\s*<\/a>/gi, "");
  out = out.replace(/<strong\b[^>]*>([\s\S]*?)<\/strong>/gi, (_m, inner: string) => `**${cleanInlineHtml(inner)}**`);
  out = out.replace(/<em\b[^>]*>([\s\S]*?)<\/em>/gi, (_m, inner: string) => `*${cleanInlineHtml(inner)}*`);
  out = out.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => `\`${decodeHtmlEntities(inner)}\``);
  out = out.replace(/<\/?(?:BlogImageZoom|figure|div|span|p|source|section)\b[^>]*>/gi, "");

  out = out.replace(/\\([{}])/g, "$1");
  return out;
}

export function convertBlogMdxToMarkdown(
  rawMdx: string,
  siteUrl: string = SITE_URL,
): { slug: string; markdown: string } | null {
  const parsed = readStaticBlogMetadata(rawMdx);
  if (!parsed || parsed.draft) return null;

  const { slug, title, date, dateModified, author, excerpt, readingTime } = parsed.strings;
  if (!slug || !title || !date || !author || !excerpt || !readingTime) return null;

  let body = rawMdx
    .replace(/^import\s+.*?;?\s*$/gm, "")
    .replace(/^\s*\{\/\*[\s\S]*?\*\/\}\s*$/gm, "");

  body = stripExportStatement(body, "metadata");
  body = stripExportStatement(body, "jsonLd");

  const withFencedPre = body
    .split(/(```[\s\S]*?```)/g)
    .map((segment, index) => (index % 2 === 1 ? segment : convertPreCodeBlocks(segment)))
    .join("");

  const transformed = withFencedPre
    .split(/(```[\s\S]*?```)/g)
    .map((segment, index) => (index % 2 === 1 ? segment : convertNonCodeMdx(segment)))
    .join("")
    .replace(/^[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const headerLines = [
    `# ${title}`,
    "",
    `> ${excerpt}`,
    "",
    `Canonical: ${siteUrl}/blog/${slug}`,
    `Author: ${author}`,
    `Published: ${date}`,
    ...(dateModified && dateModified !== date ? [`Updated: ${dateModified}`] : []),
    `Reading time: ${readingTime}`,
    "",
  ];

  return {
    slug,
    markdown: `${headerLines.join("\n")}\n${transformed}\n`,
  };
}

export function stageBlogMarkdownMirrors(
  blogDir: string,
  outputDir: string,
  siteUrl: string = SITE_URL,
): number {
  const contentDir = resolve(blogDir, "src/content");
  if (!existsSync(contentDir)) {
    throw new Error(`Blog content directory not found: ${contentDir}`);
  }
  const targetDir = resolve(outputDir, "assets/blog");
  mkdirSync(targetDir, { recursive: true });

  for (const entry of readdirSync(targetDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".md")) {
      unlinkSync(resolve(targetDir, entry.name));
    }
  }

  const files = readdirSync(contentDir).filter((file) => file.endsWith(".mdx")).sort();
  let count = 0;

  for (const file of files) {
    const raw = readFileSync(resolve(contentDir, file), "utf-8");
    const converted = convertBlogMdxToMarkdown(raw, siteUrl);
    if (!converted) continue;
    writeFileSync(resolve(targetDir, `${converted.slug}.md`), converted.markdown, "utf-8");
    count += 1;
  }

  return count;
}

const scriptPath = fileURLToPath(import.meta.url);
/* istanbul ignore if */
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const blogDir = resolve(dirname(scriptPath), "..");
  const count = stageBlogMarkdownMirrors(blogDir, resolve(blogDir, ".open-next"));
  console.log(`Generated ${count} Blog Markdown mirror files.`);
}
