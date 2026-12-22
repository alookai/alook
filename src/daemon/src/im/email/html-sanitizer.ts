import { EMAIL_BODY_MAX_LENGTH } from "@alook/shared";

const INVISIBLE_RE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF]|\uDB40[\uDC00-\uDC7F]|\uDB40[\uDD00-\uDDEF]/g;
const STRIP_BLOCKS = new Set(["script", "style", "noscript", "template", "iframe", "object", "svg", "head", "title", "canvas", "audio", "video"]);
const NEWLINE_TAGS = new Set(["br", "p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "hr"]);
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "..." };

export const stripInvisibleAndBidi = (text: string): string => text.replace(INVISIBLE_RE, "");

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, ent: string) => {
    if (ent[0] === "#") {
      const code = ent[1]?.toLowerCase() === "x" ? Number.parseInt(ent.slice(2), 16) : Number.parseInt(ent.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    return ENTITIES[ent.toLowerCase()] ?? full;
  });
}

function isCssHidden(raw: string): boolean {
  const css = decodeHtmlEntities(raw).replace(/\/\*[\s\S]*?\*\//g, "").toLowerCase();
  if (
    /(?<![-\w])display\s*:\s*none\b|(?<![-\w])visibility\s*:\s*(?:hidden|collapse)\b|(?<![-\w])(?:left|top|text-indent)\s*:\s*-\d{3,}px\b|(?<![-\w])clip\s*:\s*rect\s*\(\s*0|(?<![-\w])transform\s*:\s*scale\s*\(\s*0(?:\.0+)?\s*\)|(?<![-\w])clip-path\s*:\s*inset\s*\(\s*100%/.test(css)
    || /(?<![-\w])color\s*:\s*(?:transparent|white|#fff(?:fff(?:ff)?)?|#[0-9a-f]{3}0\b|#[0-9a-f]{6}00\b|rgb\s*\(\s*255\s*,\s*255\s*,\s*255\s*\)|rgba\s*\(\s*255\s*,\s*255\s*,\s*255\s*,[^)]*\)|(?:rgba|hsla)\s*\([^)]*,\s*0(?:\.0+)?\s*\))(?:\s*!important)?(?:\s*;|\s*$)/.test(css)
    || (/(?<![-\w])(?:max-)?(?:width|height)\s*:\s*0(?:\.0+)?(?:px|pt|em|rem|%)?(?:\s*!important)?(?:\s*;|\s*$)/.test(css) && /(?<![-\w])overflow(?:-[xy])?\s*:\s*hidden\b/.test(css))
  ) {
    return true;
  }
  const opacity = css.match(/(?<![-\w])opacity\s*:\s*([0-9]*\.?[0-9]+)(?:\s*!important)?(?:\s*;|\s*$)/);
  if (opacity && Number.parseFloat(opacity[1]!) <= 0.05) return true;
  const fontSize = css.match(/(?<![-\w])font-size\s*:\s*([0-9]*\.?[0-9]+)(px|pt|em|rem|%)?(?:\s*!important)?(?:\s*;|\s*$)/);
  if (fontSize) {
    const val = Number.parseFloat(fontSize[1]!);
    const unit = fontSize[2] ?? "px";
    if (val === 0 || ((unit === "px" || unit === "pt") && val < 1) || (unit === "%" && val < 5) || ((unit === "em" || unit === "rem") && val < 0.08)) {
      return true;
    }
  }
  return false;
}

function extractHiddenSelectors(html: string): { classes: Set<string>; ids: Set<string> } {
  const classes = new Set<string>();
  const ids = new Set<string>();
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    for (const r of m[1]!.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
      if (!isCssHidden(r[2]!)) continue;
      for (const cls of r[1]!.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) classes.add(cls[1]!.toLowerCase());
      for (const id of r[1]!.matchAll(/#([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) ids.add(id[1]!.toLowerCase());
    }
  }
  return { classes, ids };
}

function isTagHidden(rawAttrs: string, hidden: { classes: ReadonlySet<string>; ids: ReadonlySet<string> }): boolean {
  const attrs = decodeHtmlEntities(rawAttrs);
  if (/(?:^|\s)hidden(?:\s|=|$)|(?:^|\s)aria-hidden\s*=\s*(?:"true"|'true'|true)\b/i.test(attrs)) return true;
  const style = attrs.match(/(?:^|\s)style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  if (style && isCssHidden(style[1] ?? style[2] ?? style[3] ?? "")) return true;
  if (hidden.classes.size > 0) {
    const cls = attrs.match(/(?:^|\s)class\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    if ((cls?.[1] ?? cls?.[2] ?? cls?.[3] ?? "").toLowerCase().split(/\s+/).some((c) => hidden.classes.has(c))) return true;
  }
  if (hidden.ids.size > 0) {
    const id = attrs.match(/(?:^|\s)id\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const idVal = (id?.[1] ?? id?.[2] ?? id?.[3] ?? "").toLowerCase();
    if (idVal && hidden.ids.has(idVal)) return true;
  }
  return false;
}

function findTagEnd(html: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i]!;
    if (quote) { if (ch === quote) quote = null; }
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ">") return i;
  }
  return -1;
}

export function sanitizeHtmlToPlainText(html: string, maxLength = EMAIL_BODY_MAX_LENGTH): string {
  const hidden = extractHiddenSelectors(html);
  let out = "";
  let i = 0;
  let stripBlock: string | null = null;
  const hiddenStack: string[] = [];

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      if (!stripBlock && !hiddenStack.length) out += html.slice(i);
      break;
    }
    if (lt > i && !stripBlock && !hiddenStack.length) out += html.slice(i, lt);
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    const gt = findTagEnd(html, lt + 1);
    if (gt === -1) break;
    const rawTag = html.slice(lt + 1, gt).trim();
    i = gt + 1;

    const m = rawTag.match(/^(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)([\s\S]*)$/);
    if (!m) continue;
    const closing = m[1] === "/";
    const tag = m[2]!.toLowerCase();
    const rest = m[3] ?? "";
    const selfClosing = rest.trimEnd().endsWith("/") || VOID_TAGS.has(tag);

    if (stripBlock) {
      if (closing && tag === stripBlock) stripBlock = null;
      continue;
    }
    if (!closing && STRIP_BLOCKS.has(tag)) {
      if (!selfClosing) stripBlock = tag;
      continue;
    }
    if (hiddenStack.length) {
      if (closing && hiddenStack[hiddenStack.length - 1] === tag) hiddenStack.pop();
      else if (!closing && !selfClosing && hiddenStack[hiddenStack.length - 1] === tag) hiddenStack.push(tag);
      continue;
    }
    if (!closing && isTagHidden(rest, hidden)) {
      if (!selfClosing) hiddenStack.push(tag);
      continue;
    }
    if (tag !== "img" && NEWLINE_TAGS.has(tag)) out += "\n";
  }

  return stripInvisibleAndBidi(decodeHtmlEntities(out))
    .replace(/\r\n|\r/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, maxLength);
}
