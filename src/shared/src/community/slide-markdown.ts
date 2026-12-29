export const SLIDE_THEMES = ["alook-light", "alook-dark", "paper", "swiss", "editorial", "noir"] as const;
export type SlideTheme = (typeof SLIDE_THEMES)[number];
export const SLIDE_FONTS = ["serif", "sans", "mono"] as const;
export type SlideFont = (typeof SLIDE_FONTS)[number];
export const SLIDE_LAYOUTS = ["cover", "default", "split", "two-col", "quote"] as const;
export type SlideLayout = (typeof SLIDE_LAYOUTS)[number];
export const SLIDE_TONES = ["surface", "tinted", "inverted"] as const;
export type SlideTone = (typeof SLIDE_TONES)[number];
export const SLIDE_ACCENT_SWATCHES = ["#3D67A8", "#C84B31", "#2F7D6D", "#6B5CA5", "#B47B2B", "#1F1A15"] as const;

export interface SlideItem {
  layout: SlideLayout;
  kicker?: string;
  tone: SlideTone;
  accent?: string;
  classNames?: string[];
  clicks: boolean;
  body: string;
}

export interface SlidesDeck {
  theme: SlideTheme;
  font: SlideFont;
  accent?: string;
  slides: SlideItem[];
}

export type SlideBlock =
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "paragraph"; text: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "quote"; text: string; attribution?: string }
  | { type: "code"; language: string; code: string }
  | { type: "image"; src: string; alt: string }
  | { type: "col-break" };

export type SlideInlineToken =
  | { type: "text" | "bold" | "italic" | "code"; text: string }
  | { type: "link"; text: string; href: string };

const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const SLIDE_CLASS_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const ASSET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:png|jpe?g|webp|gif)$/i;
const ASSET_PATH_RE = /^(?:\.\/)?assets\/([^/?#\\]+)$/;
const IMAGE_LINE_RE = /^!\[([^\]]*)\]\(([^)\s]+)\)$/;

function parseDirectiveLine(trimmed: string): { key: string; val: string } | null {
  if (!trimmed.startsWith("<!--") || !trimmed.endsWith("-->") || trimmed.length < 7) return null;
  const inner = trimmed.slice(4, -3).trim();
  if (!inner) return null;
  const colon = inner.indexOf(":");
  const rawKey = (colon >= 0 ? inner.slice(0, colon) : inner).trim();
  if (!/^[a-z-]+$/i.test(rawKey)) return null;
  return { key: rawKey.toLowerCase(), val: colon >= 0 ? inner.slice(colon + 1).trim() : "" };
}

const INLINE_DELIMITERS: ReadonlyArray<{ mark: string; type: "code" | "bold" | "italic" }> = [
  { mark: "`", type: "code" },
  { mark: "**", type: "bold" },
  { mark: "*", type: "italic" },
];

function isOneOf<T extends string>(list: readonly T[], value: string): value is T {
  return (list as readonly string[]).includes(value);
}

export function defaultSlideFontForTheme(theme: SlideTheme): SlideFont {
  return theme === "paper" || theme === "editorial" ? "serif" : "sans";
}

export function normalizeSlideHexColor(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && HEX_RE.test(trimmed) ? trimmed : undefined;
}

export function isSafeSlideAssetName(name: string): boolean {
  return ASSET_NAME_RE.test(name) && !name.includes("..");
}

export function parseSlideAssetPath(src: string): string | null {
  const m = ASSET_PATH_RE.exec(src.trim());
  if (!m?.[1]) return null;
  try {
    const decoded = decodeURIComponent(m[1]);
    return decoded === m[1] && isSafeSlideAssetName(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

export function isSafeSlideExternalUrl(url: string): boolean {
  const trimmed = url.trim();
  return trimmed.length > 0 && !/[\u0000-\u001f\u007f]/.test(trimmed) && /^https?:\/\/[^\s<>]+$/i.test(trimmed);
}

export function buildSlideAssetUrl(name: string, assetBaseUrl: string): string {
  let end = assetBaseUrl.length;
  while (end > 0 && assetBaseUrl[end - 1] === "/") end--;
  const base = assetBaseUrl.slice(0, end);
  const q = base.indexOf("?");
  const seg = `/${encodeURIComponent(name)}`;
  return q >= 0 ? `${base.slice(0, q)}${seg}${base.slice(q)}` : `${base}${seg}`;
}

export function resolveSlideImageSrc(src: string, assetBaseUrl: string): string | null {
  const name = parseSlideAssetPath(src);
  if (name) return buildSlideAssetUrl(name, assetBaseUrl);
  return isSafeSlideExternalUrl(src) ? src.trim() : null;
}

function splitSlideSections(markdown: string): string[] {
  const sections: string[] = [];
  let cur: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const t = line.trim();
    const fm = /^(`{3,}|~{3,})/.exec(t);
    if (fm) {
      fence = !fence ? fm[1]![0]! : (t.startsWith(fence.repeat(3)) ? null : fence);
      cur.push(line);
      continue;
    }
    if (!fence && /^-{3,}$/.test(t)) {
      sections.push(cur.join("\n"));
      cur = [];
    } else {
      cur.push(line);
    }
  }
  sections.push(cur.join("\n"));
  return sections;
}

export function normalizeSlideClassNames(raw: string | readonly string[] | undefined): string[] {
  if (!raw) return [];
  const tokens = typeof raw === "string" ? raw.trim().split(/\s+/) : raw;
  const out: string[] = [];
  for (const tok of tokens) {
    const t = tok.trim();
    if (SLIDE_CLASS_RE.test(t) && !out.includes(t)) {
      out.push(t);
      if (out.length >= 8) break;
    }
  }
  return out;
}

export function parseSlidesDeck(markdown: string): SlidesDeck {
  const sections = splitSlideSections(markdown);
  let theme: SlideTheme = "alook-light";
  let explicitFont: SlideFont | undefined;
  let deckAccent: string | undefined;
  const slides: SlideItem[] = [];

  for (let i = 0; i < sections.length; i++) {
    let layout: SlideLayout = i === 0 ? "cover" : "default";
    let explicitLayout = false;
    let kicker: string | undefined;
    let tone: SlideTone = "surface";
    let slideAccent: string | undefined;
    let classNames: string[] = [];
    let clicks = false;
    let sawSlideDir = false;
    let inHeader = true;
    const bodyLines: string[] = [];

    for (const line of sections[i]!.split("\n")) {
      const t = line.trim();
      if (inHeader && !t) continue;
      const dir = inHeader ? parseDirectiveLine(t) : null;
      if (dir) {
        const { key, val } = dir;
        const low = val.toLowerCase();
        if (i === 0 && key === "theme") {
          const normalized = low === "alook" ? "alook-light" : low;
          if (isOneOf(SLIDE_THEMES, normalized)) theme = normalized;
        } else if (i === 0 && key === "font" && isOneOf(SLIDE_FONTS, low)) explicitFont = low;
        else if (key === "accent") {
          const valid = normalizeSlideHexColor(val);
          if (valid) {
            if (i === 0 && !sawSlideDir && !deckAccent) deckAccent = valid;
            else { slideAccent = valid; sawSlideDir = true; }
          }
        } else if (key === "layout" && isOneOf(SLIDE_LAYOUTS, low)) { layout = low; explicitLayout = true; sawSlideDir = true; }
        else if (key === "tone" && isOneOf(SLIDE_TONES, low)) { tone = low; sawSlideDir = true; }
        else if (key === "kicker" && val) { kicker = val.slice(0, 80); sawSlideDir = true; }
        else if (key === "class" && val) { classNames = normalizeSlideClassNames([...classNames, ...val.split(/\s+/)]); sawSlideDir = true; }
        else if (key === "clicks" && (val === "" || low === "true")) { clicks = true; sawSlideDir = true; }
        continue;
      }
      inHeader = false;
      bodyLines.push(line);
    }
    const body = bodyLines.join("\n").trim();
    if (!explicitLayout && i === 0 && !body && !kicker) continue;
    slides.push({
      layout,
      ...(kicker ? { kicker } : {}),
      tone,
      ...(slideAccent ? { accent: slideAccent } : {}),
      ...(classNames.length > 0 ? { classNames } : {}),
      clicks,
      body,
    });
  }

  if (slides.length === 0) slides.push({ layout: "cover", tone: "surface", clicks: false, body: "# Untitled deck" });
  const font = explicitFont ?? defaultSlideFontForTheme(theme);
  return { theme, font, ...(deckAccent ? { accent: deckAccent } : {}), slides };
}

export function serializeSlidesDeck(deck: SlidesDeck): string {
  const theme = isOneOf(SLIDE_THEMES, deck.theme) ? deck.theme : "alook-light";
  const defaultFont = defaultSlideFontForTheme(theme);
  const font = isOneOf(SLIDE_FONTS, deck.font) ? deck.font : defaultFont;
  const deckAccent = normalizeSlideHexColor(deck.accent);
  return `${deck.slides.map((s, idx) => {
    const dirs: string[] = [];
    if (idx === 0) {
      if (theme !== "alook-light") dirs.push(`<!-- theme: ${theme} -->`);
      if (font !== defaultFont) dirs.push(`<!-- font: ${font} -->`);
      if (deckAccent) dirs.push(`<!-- accent: ${deckAccent} -->`);
    }
    if (s.layout !== (idx === 0 ? "cover" : "default")) dirs.push(`<!-- layout: ${s.layout} -->`);
    if (s.kicker?.trim()) dirs.push(`<!-- kicker: ${s.kicker.trim().replaceAll("-->", "").slice(0, 80)} -->`);
    if (s.tone !== "surface") dirs.push(`<!-- tone: ${s.tone} -->`);
    const slideAccent = normalizeSlideHexColor(s.accent);
    if (slideAccent && (idx > 0 || slideAccent !== deckAccent)) dirs.push(`<!-- accent: ${slideAccent} -->`);
    const safeClasses = normalizeSlideClassNames(s.classNames);
    if (safeClasses.length > 0) dirs.push(`<!-- class: ${safeClasses.join(" ")} -->`);
    if (s.clicks) dirs.push("<!-- clicks -->");
    const body = s.body.trim();
    return dirs.length ? (body ? `${dirs.join("\n")}\n\n${body}` : dirs.join("\n")) : body;
  }).join("\n\n---\n\n")}\n`;
}

export function parseSlideBlocks(body: string): SlideBlock[] {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const blocks: SlideBlock[] = [];
  for (let i = 0; i < lines.length; ) {
    const t = lines[i]!.trim();
    if (!t) { i++; continue; }
    if (t === "|||") { blocks.push({ type: "col-break" }); i++; continue; }
    const fence = /^(`{3,}|~{3,})(.*)$/.exec(t);
    if (fence) {
      const marker = fence[1]![0]!.repeat(3);
      const codeLines: string[] = [];
      for (i++; i < lines.length && !lines[i]!.trim().startsWith(marker); i++) codeLines.push(lines[i]!);
      if (i < lines.length) i++;
      blocks.push({ type: "code", language: (fence[2] ?? "").trim().slice(0, 32), code: codeLines.join("\n") });
      continue;
    }
    const hm = /^(#{1,3})\s+(.+)$/.exec(t);
    if (hm) { blocks.push({ type: "heading", level: hm[1]!.length as 1 | 2 | 3, text: hm[2]!.trim() }); i++; continue; }
    const im = IMAGE_LINE_RE.exec(t);
    if (im) { blocks.push({ type: "image", alt: im[1]!.trim(), src: im[2]!.trim() }); i++; continue; }
    if (t.startsWith(">")) {
      const q: string[] = [];
      for (; i < lines.length && lines[i]!.trim().startsWith(">"); i++) q.push(lines[i]!.trim().replace(/^>\s?/, ""));
      const attribution = q.length > 1 && /^[—–-]{1,2}\s*/.test(q.at(-1)!) ? q.pop()!.replace(/^[—–-]{1,2}\s*/, "").trim() : undefined;
      blocks.push({ type: "quote", text: q.join(" ").trim(), ...(attribution ? { attribution } : {}) });
      continue;
    }
    if (/^(?:[-*+]|\d+\.)\s+/.test(t)) {
      const ordered = /^\d+\.\s+/.test(t);
      const re = ordered ? /^\d+\.\s+(.*)$/ : /^[-*+]\s+(.*)$/;
      const items: string[] = [];
      for (; i < lines.length; i++) {
        const m = re.exec(lines[i]!.trim());
        if (!m) break;
        items.push(m[1]!.trim());
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }
    const p: string[] = [t];
    for (i++; i < lines.length; i++) {
      const next = lines[i]!.trim();
      if (!next || next === "|||" || /^(?:#{1,3}\s+|```|~~~|>|[-*+]\s+|\d+\.\s+|!\[)/.test(next)) break;
      p.push(next);
    }
    blocks.push({ type: "paragraph", text: p.join(" ") });
  }
  return blocks;
}

export type PartitionedSlideBlocks =
  | { kind: "split"; copy: SlideBlock[]; image: SlideBlock | null }
  | { kind: "two-col"; head: SlideBlock[]; left: SlideBlock[]; right: SlideBlock[]; leftClicks: number }
  | { kind: "flow"; blocks: SlideBlock[] };

export function partitionSlideBlocks(slide: Pick<SlideItem, "layout" | "body" | "clicks">): PartitionedSlideBlocks {
  const blocks = parseSlideBlocks(slide.body);
  if (slide.layout === "split") {
    const imgIdx = blocks.findIndex((b) => b.type === "image");
    return { kind: "split", copy: blocks.filter((_, idx) => idx !== imgIdx), image: imgIdx >= 0 ? blocks[imgIdx]! : null };
  }
  if (slide.layout === "two-col") {
    const breakIdx = blocks.findIndex((b) => b.type === "col-break");
    const head = blocks[0]?.type === "heading" ? [blocks[0]] : [];
    const rest = blocks.slice(head.length);
    const left = breakIdx >= 0 ? blocks.slice(head.length, breakIdx) : rest.slice(0, Math.ceil(rest.length / 2));
    const right = breakIdx >= 0 ? blocks.slice(breakIdx + 1) : rest.slice(Math.ceil(rest.length / 2));
    const leftClicks = slide.clicks ? left.reduce((n, b) => n + (b.type === "list" ? b.items.length : 0), 0) : 0;
    return { kind: "two-col", head, left, right, leftClicks };
  }
  return { kind: "flow", blocks };
}

export function parseSlideInline(text: string): SlideInlineToken[] {
  const tokens: SlideInlineToken[] = [];
  const len = text.length;
  const noCloseDelimiter = new Set<string>();
  let nextCloseBracket = -2;
  let nextCloseParen = -2;
  let plainStart = 0;
  let i = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) tokens.push({ type: "text", text: text.slice(plainStart, end) });
  };

  while (i < len) {
    let matched = false;
    for (const { mark, type } of INLINE_DELIMITERS) {
      if (!text.startsWith(mark, i)) continue;
      if (noCloseDelimiter.has(mark)) break;
      const close = text.indexOf(mark, i + mark.length);
      if (close < 0) { noCloseDelimiter.add(mark); break; }
      if (close > i + mark.length) {
        flushPlain(i);
        tokens.push({ type, text: text.slice(i + mark.length, close) });
        i = close + mark.length;
        plainStart = i;
        matched = true;
      }
      break;
    }
    if (matched) continue;

    if (text[i] === "[" && nextCloseBracket !== -1) {
      if (nextCloseBracket <= i) nextCloseBracket = text.indexOf("]", i + 1);
      const labelEnd = nextCloseBracket;
      if (labelEnd < 0) { i++; continue; }
      if (labelEnd > i + 1 && text[labelEnd + 1] === "(") {
        const hrefStart = labelEnd + 2;
        if (nextCloseParen !== -1 && nextCloseParen < hrefStart) nextCloseParen = text.indexOf(")", hrefStart);
        if (nextCloseParen > hrefStart && nextCloseParen - hrefStart <= 2048) {
          let j = hrefStart;
          const maxEnd = Math.min(len, hrefStart + 2048);
          let depth = 0;
          let valid = true;
          while (j < maxEnd) {
            const c = text[j]!;
            if (/\s/.test(c)) { valid = false; break; }
            if (c === "(") depth++;
            else if (c === ")") {
              if (depth === 0) break;
              depth--;
            }
            j++;
          }
          if (valid && j < maxEnd && j > hrefStart && text[j] === ")") {
            const label = text.slice(i + 1, labelEnd);
            const href = text.slice(hrefStart, j);
            flushPlain(i);
            tokens.push(isSafeSlideExternalUrl(href) ? { type: "link", text: label, href: href.trim() } : { type: "text", text: label });
            i = j + 1;
            plainStart = i;
            continue;
          }
        }
      }
    }
    i++;
  }

  flushPlain(len);
  return tokens;
}

export function countSlideClicks(slide: SlideItem): number {
  return slide.clicks ? parseSlideBlocks(slide.body).reduce((n, b) => n + (b.type === "list" ? b.items.length : 0), 0) : 0;
}

export function extractSlideBrandAccentTexts(
  deck: SlidesDeck,
  hasCustomTheme = false,
): string[] {
  if (hasCustomTheme) {
    return deck.slides.flatMap((slide) => (slide.kicker ? [slide.kicker, slide.body] : [slide.body]));
  }
  if (deck.theme !== "alook-light" && deck.theme !== "alook-dark") return [];
  const accents: string[] = [];
  for (const slide of deck.slides) {
    for (const block of parseSlideBlocks(slide.body)) {
      if (block.type !== "heading" && block.type !== "quote") continue;
      for (const token of parseSlideInline(block.text)) {
        if (token.type === "italic") accents.push(token.text);
      }
    }
  }
  return accents;
}
