import { buildSlideAssetUrl, parseSlideAssetPath } from "./slide-markdown"
import { utf8ByteLength } from "../lib/utf8"

export const SLIDE_THEME_CSS_MAX_BYTES = 64 * 1024

export const SLIDE_BUILTIN_THEME_CSS = [
  `:where(.alook-slide-stage){--slide-stage-bg:#eee8dc;--slide-bg:#faf6ee;--slide-card-bg:#fffdf8;--slide-ink:#1f1a15;--slide-muted:#5e5446;--slide-accent:#3d67a8;--slide-border:rgb(31 26 21/12%);--slide-stage-ink:var(--slide-ink)}`,
  `:where(.alook-slide-stage[data-theme="alook-light"]){--slide-stage-bg:#e0d5c0;--slide-bg:#faf6ee;--slide-card-bg:#fffdf8;--slide-ink:#1f1a15;--slide-muted:#5a5041;--slide-accent:#3d67a8;--slide-border:#d9cdb7;--slide-stage-ink:#1f1a15}`,
  `:where(.alook-slide-stage[data-theme="alook-dark"]){--slide-stage-bg:#000000;--slide-bg:#000000;--slide-card-bg:#0d0d0d;--slide-ink:#ededed;--slide-muted:#9e9e9e;--slide-accent:#5b7cff;--slide-border:rgb(255 255 255/10%);--slide-stage-ink:#ededed}`,
  `:where(.alook-slide-stage[data-theme="paper"]){--slide-stage-bg:#eee8dc;--slide-bg:#faf6ee;--slide-card-bg:#fffdf8;--slide-ink:#1f1a15;--slide-muted:#5e5446;--slide-border:rgb(31 26 21/12%);--slide-stage-ink:var(--slide-ink)}`,
  `:where(.alook-slide-stage[data-theme="swiss"]){--slide-stage-bg:#e8e8e6;--slide-bg:#ffffff;--slide-card-bg:#f7f7f5;--slide-ink:#141414;--slide-muted:#595959;--slide-border:rgb(20 20 20/12%);--slide-stage-ink:var(--slide-ink)}`,
  `:where(.alook-slide-stage[data-theme="editorial"]){--slide-stage-bg:#e9e2d6;--slide-bg:#f7f2e7;--slide-card-bg:#fdfaf3;--slide-ink:#1b1917;--slide-muted:#625b52;--slide-border:rgb(27 25 23/14%);--slide-stage-ink:var(--slide-ink)}`,
  `:where(.alook-slide-stage[data-theme="noir"]){--slide-stage-bg:#090a0e;--slide-bg:#12141a;--slide-card-bg:#1a1d26;--slide-ink:#f2f3f5;--slide-muted:#9aa1b0;--slide-border:rgb(255 255 255/14%);--slide-stage-ink:var(--slide-ink)}`,
  `:where(.alook-slide-stage[data-font="serif"]){--slide-display-font:var(--font-literata,Georgia,"Times New Roman",serif);--slide-body-font:var(--font-dm-sans,"DM Sans",ui-sans-serif,system-ui,sans-serif);--slide-h-weight:400;--slide-h-tracking:-0.015em}:where(.alook-slide-stage[data-font="sans"]){--slide-display-font:var(--font-dm-sans,"DM Sans",ui-sans-serif,system-ui,sans-serif);--slide-body-font:var(--font-dm-sans,"DM Sans",ui-sans-serif,system-ui,sans-serif);--slide-h-weight:600;--slide-h-tracking:-0.025em}:where(.alook-slide-stage[data-font="mono"]){--slide-display-font:var(--font-dm-mono,"DM Mono",ui-monospace,Menlo,monospace);--slide-body-font:var(--font-dm-mono,"DM Mono",ui-monospace,Menlo,monospace);--slide-h-weight:500;--slide-h-tracking:-0.02em}:where(.alook-slide-stage[data-theme="alook-light"][data-font="sans"],.alook-slide-stage[data-theme="alook-dark"][data-font="sans"]){--slide-h-weight:800;--slide-h-tracking:-0.04em}`,
  `:where(.alook-slide-card){border-radius:14px;border:1px solid var(--slide-border);box-shadow:0 16px 40px rgb(0 0 0/12%)}:where(.alook-slide-canvas){padding:52px 60px;background-color:var(--slide-bg);color:var(--slide-ink);font-family:var(--slide-body-font);overflow:hidden}:where(.alook-slide-canvas[data-tone="tinted"]){background-color:color-mix(in oklab,var(--slide-accent,#3D67A8) 10%,var(--slide-bg))}:where(.alook-slide-canvas[data-tone="inverted"]){background-color:var(--slide-ink);color:var(--slide-bg);--slide-muted:color-mix(in oklab,var(--slide-bg) 72%,transparent);--slide-border:color-mix(in oklab,var(--slide-bg) 18%,transparent)}:where(.alook-slide-stage[data-theme="noir"]) :where(.alook-slide-canvas[data-tone="inverted"]){background-color:#f5f3ee;color:#141414;--slide-muted:#525252;--slide-border:rgb(20 20 20/14%)}`,
  `:where(.alook-slide-kicker){font-size:13px;font-weight:600;letter-spacing:0.1em;text-transform:uppercase;color:var(--slide-accent,#3D67A8);margin-bottom:14px}:where(.alook-slide-canvas[data-tone="inverted"]) :where(.alook-slide-kicker){color:color-mix(in oklab,var(--slide-accent,#3D67A8) 72%,white)}:where(.alook-slide-canvas h1,.alook-slide-canvas h2,.alook-slide-canvas h3,.alook-slide-canvas .alook-slide-title){font-family:var(--slide-display-font);font-weight:var(--slide-h-weight,400);letter-spacing:var(--slide-h-tracking,-0.015em);line-height:1.08;margin:0 0 18px}:where(.alook-slide-canvas h1){font-size:56px}:where(.alook-slide-canvas h2){font-size:42px}:where(.alook-slide-canvas h3){font-size:26px;margin-bottom:12px}:where(.alook-slide-canvas p){font-size:21px;line-height:1.55;margin:0 0 14px;color:var(--slide-muted)}:where(.alook-slide-canvas ul,.alook-slide-canvas ol){margin:8px 0 0;padding-left:24px;font-size:21px;line-height:1.6}:where(.alook-slide-canvas ul){list-style:disc}:where(.alook-slide-canvas ol){list-style:decimal}:where(.alook-slide-canvas li){margin-block:8px;transition:opacity 150ms ease}.alook-slide-canvas li[data-hidden="true"]{opacity:0.14}:where(.alook-slide-canvas code){font-family:var(--font-dm-mono,"DM Mono",ui-monospace,Menlo,monospace);font-size:0.86em;padding:2px 6px;border-radius:6px;background:color-mix(in oklab,var(--slide-ink) 8%,transparent)}:where(.alook-slide-canvas pre){margin:12px 0 0;padding:16px 20px;border-radius:12px;border:1px solid var(--slide-border);background:var(--slide-card-bg);font-family:var(--font-dm-mono,"DM Mono",ui-monospace,Menlo,monospace);font-size:15px;line-height:1.55;overflow:hidden}:where(.alook-slide-canvas pre code){background:none;padding:0;border:0;box-shadow:none}:where(.alook-slide-canvas a){color:var(--slide-accent,#3D67A8);text-decoration:underline;text-underline-offset:3px}`,
  `:where(.alook-slide-canvas[data-layout="cover"] .alook-slide-body){max-width:780px}:where(.alook-slide-canvas[data-layout="cover"] h1,.alook-slide-canvas[data-layout="cover"] .alook-slide-title){font-size:68px;line-height:1.04}:where(.alook-slide-canvas[data-layout="cover"] p){font-size:24px}:where(.alook-slide-canvas[data-layout="quote"] .alook-slide-body){max-width:760px;margin:0 auto;text-align:center}:where(.alook-slide-canvas[data-layout="quote"] blockquote){margin:0}:where(.alook-slide-canvas[data-layout="quote"] blockquote p){font-family:var(--slide-display-font);font-weight:var(--slide-h-weight,400);font-size:42px;line-height:1.22;color:inherit}:where(.alook-slide-canvas[data-layout="quote"] cite){display:block;margin-top:20px;font-style:normal;font-size:17px;color:var(--slide-muted)}:where(.alook-slide-split){display:grid;grid-template-columns:1.05fr 0.95fr;gap:38px;align-items:center;height:100%}:where(.alook-slide-media){margin:0;width:100%;height:100%;display:flex;align-items:center;justify-content:center}:where(.alook-slide-media img){max-width:100%;max-height:410px;object-fit:contain;border-radius:12px;border:1px solid var(--slide-border)}:where(.alook-slide-cols){display:grid;grid-template-columns:1fr 1fr;gap:28px;margin-top:12px}`,
  `:where(.alook-slide-stage[data-theme="alook-light"],.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-canvas h1,.alook-slide-canvas h2,.alook-slide-canvas h3,.alook-slide-canvas .alook-slide-title){line-height:1.0}:where(.alook-slide-stage[data-theme="alook-light"],.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-canvas[data-layout="cover"] h1,.alook-slide-canvas[data-layout="cover"] .alook-slide-title){font-size:68px;line-height:0.98;letter-spacing:-0.045em}:where(.alook-slide-stage[data-theme="alook-light"],.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-canvas h2){font-size:44px;letter-spacing:-0.035em}:where(.alook-slide-stage[data-theme="alook-light"],.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-canvas h3){font-size:24px;font-weight:750;letter-spacing:-0.02em}:where(.alook-slide-stage[data-theme="alook-light"],.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-canvas h1 em,.alook-slide-canvas h2 em,.alook-slide-canvas h3 em,.alook-slide-canvas blockquote em){font-style:normal;font-family:var(--font-brand,"Caveat","Zhi Mang Xing",cursive);font-weight:700;font-size:1.18em;letter-spacing:0;color:var(--slide-accent)}:where(.alook-slide-stage[data-theme="alook-light"],.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-canvas[data-layout="quote"] blockquote p){font-weight:800;letter-spacing:-0.03em;font-size:40px;line-height:1.16}:where(.alook-slide-stage[data-theme="alook-light"],.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-kicker){display:inline-flex;align-items:center;gap:7px;width:fit-content;padding:5px 13px;border:0;border-radius:10px 14px 11px 13px/12px 10px 13px 11px;rotate:-1.5deg;transform-origin:left center;font-family:var(--font-dm-sans,"DM Sans",system-ui,sans-serif);font-size:13px;font-weight:700;text-transform:none;letter-spacing:-0.01em;margin-bottom:18px}:where(.alook-slide-stage[data-theme="alook-light"],.alook-slide-stage[data-theme="alook-dark"]) :where(div.alook-slide-kicker)::before{content:"";width:6px;height:6px;border-radius:999px;flex-shrink:0}`,
  `:where(.alook-slide-stage[data-theme="alook-light"]) :where(.alook-slide-card){border:1.5px solid #c9bba1;border-radius:18px;box-shadow:inset 0 2px 0 rgb(255 253 248/88%),0 5px 0 #b9a67e,0 22px 46px -12px rgb(60 45 20/26%)}:where(.alook-slide-stage[data-theme="alook-light"]) :where(.alook-slide-canvas){background-color:#faf6ee;background-image:linear-gradient(rgb(188 214 230/62%) 1px,transparent 1px),linear-gradient(90deg,rgb(188 214 230/62%) 1px,transparent 1px);background-size:32px 32px}:where(.alook-slide-stage[data-theme="alook-light"]) :where(.alook-slide-kicker){background:#dbe6f6;color:#2f5591;box-shadow:inset 0 1px 0 rgb(255 255 255/60%),0 1px 0 rgb(60 45 20/8%),0 4px 8px -3px rgb(60 45 20/32%)}:where(.alook-slide-stage[data-theme="alook-light"]) :where(div.alook-slide-kicker)::before{background:#3d67a8}:where(.alook-slide-stage[data-theme="alook-light"]) :where(.alook-slide-cols>.alook-slide-col){background:#fffdf8;border:1px solid #d9cdb7;border-radius:16px;padding:24px 26px;box-shadow:inset 0 1px 0 rgb(255 255 255/90%),0 4px 0 #d9cdb7,0 14px 26px -14px rgb(60 45 20/26%)}:where(.alook-slide-stage[data-theme="alook-light"]) :where(.alook-slide-canvas :not(pre)>code){background:#e3d8c4;color:#1f1a15;border:1.5px solid #c9bba1;border-radius:7px;padding:2px 8px;box-shadow:0 2px 0 #b9a67e;font-family:var(--font-dm-mono,"DM Mono",ui-monospace,monospace);font-size:0.8em;font-weight:500}:where(.alook-slide-stage[data-theme="alook-light"]) :where(.alook-slide-canvas pre){background:linear-gradient(180deg,#e4dac9,#f3ecdf);border:0;border-radius:12px;padding:15px 18px;box-shadow:inset 0 2.5px 5px -1px rgb(70 50 25/32%),inset 0 -1px 0 rgb(255 255 255/88%),inset 0 0 0 1px rgb(60 45 20/8%);color:#1f1a15}:where(.alook-slide-stage[data-theme="alook-light"]) :where(.alook-slide-canvas li)::marker{color:var(--slide-accent,#3d67a8)}:where(.alook-slide-stage[data-theme="alook-light"]) :where(.alook-slide-canvas[data-tone="tinted"]){background-color:#e4eef0}:where(.alook-slide-stage[data-theme="alook-light"]) :where(.alook-slide-canvas[data-tone="inverted"]){background-color:#1f1c18;color:#f1e3c2;--slide-muted:#c8bba0;--slide-accent:#78a0dc;--slide-border:#2a2620;background-image:linear-gradient(rgb(241 227 194/7%) 1px,transparent 1px),linear-gradient(90deg,rgb(241 227 194/7%) 1px,transparent 1px)}:where(.alook-slide-stage[data-theme="alook-light"]) :where(.alook-slide-canvas[data-tone="inverted"]) :where(.alook-slide-kicker){background:#2d2922;color:#f1e3c2;box-shadow:inset 0 1px 0 rgb(255 255 255/12%),0 4px 10px -2px rgb(0 0 0/50%)}:where(.alook-slide-stage[data-theme="alook-light"]) :where(.alook-slide-canvas[data-tone="inverted"]) :where(div.alook-slide-kicker)::before{background:#78a0dc}:where(.alook-slide-stage[data-theme="alook-light"]) :where(.alook-slide-canvas[data-tone="inverted"]) :where(.alook-slide-cols>.alook-slide-col){background:#26221c;border-color:#363028;box-shadow:inset 0 1px 0 rgb(255 255 255/8%),0 4px 0 #14110e}`,
  `:where(.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-card){border:1px solid rgb(91 124 255/34%);border-radius:18px;box-shadow:inset 0 0 28px rgb(91 124 255/10%),0 4px 0 rgb(91 124 255/36%),0 14px 36px rgb(91 124 255/18%),0 24px 60px rgb(0 0 0/88%)}:where(.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-canvas){background-color:#000000;background-image:radial-gradient(58% 55% at 88% 10%,rgb(91 124 255/16%),transparent 70%),linear-gradient(rgb(255 255 255/4.5%) 1px,transparent 1px),linear-gradient(90deg,rgb(255 255 255/4.5%) 1px,transparent 1px);background-size:100% 100%,32px 32px,32px 32px}:where(.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-canvas h1 em,.alook-slide-canvas h2 em,.alook-slide-canvas h3 em,.alook-slide-canvas blockquote em){color:#7d98ff;text-shadow:0 0 18px rgb(91 124 255/42%)}:where(.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-kicker){background:#1b2552;color:#d3dcff;box-shadow:inset 0 1px 0 rgb(255 255 255/14%),0 0 14px rgb(91 124 255/44%)}:where(.alook-slide-stage[data-theme="alook-dark"]) :where(div.alook-slide-kicker)::before{background:#7d98ff;box-shadow:0 0 8px #5b7cff}:where(.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-cols>.alook-slide-col){background:radial-gradient(120% 130% at 50% 0%,rgb(91 124 255/13%),transparent 55%),linear-gradient(#15161c,#0b0c0f);border:1px solid rgb(255 255 255/10%);border-radius:16px;padding:24px 26px;box-shadow:inset 0 1px 0 rgb(255 255 255/10%),0 4px 0 rgb(91 124 255/28%),0 14px 28px -12px rgb(91 124 255/26%)}:where(.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-canvas :not(pre)>code){background:linear-gradient(#1a1b22,#0f1014);color:#d3dcff;border:1px solid rgb(91 124 255/40%);border-radius:7px;padding:2px 8px;box-shadow:inset 0 0 8px rgb(91 124 255/22%),0 2px 0 rgb(91 124 255/48%);font-family:var(--font-dm-mono,"DM Mono",ui-monospace,monospace);font-size:0.8em}:where(.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-canvas pre){background:linear-gradient(180deg,#040405,#15171c);border:0;border-radius:12px;padding:15px 18px;box-shadow:inset 0 4px 6px -2px #000,inset 0 -1px 0 rgb(210 220 240/28%),inset 0 0 0 1px rgb(255 255 255/6%);color:#d3dcff}:where(.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-canvas li)::marker{color:#7d98ff}:where(.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-canvas[data-tone="tinted"]){background-color:#0b1022}:where(.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-canvas[data-tone="inverted"]){background-color:#faf6ee;color:#1f1a15;--slide-muted:#5a5041;--slide-accent:#3d67a8;--slide-border:#d9cdb7;background-image:linear-gradient(rgb(188 214 230/62%) 1px,transparent 1px),linear-gradient(90deg,rgb(188 214 230/62%) 1px,transparent 1px);background-size:32px 32px}:where(.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-canvas[data-tone="inverted"]) :where(h1 em,h2 em,h3 em,blockquote em){color:#3d67a8;text-shadow:none}:where(.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-canvas[data-tone="inverted"]) :where(.alook-slide-kicker){background:#dbe6f6;color:#2f5591;box-shadow:inset 0 1px 0 rgb(255 255 255/60%),0 4px 8px -3px rgb(60 45 20/32%)}:where(.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-canvas[data-tone="inverted"]) :where(div.alook-slide-kicker)::before{background:#3d67a8;box-shadow:none}:where(.alook-slide-stage[data-theme="alook-dark"]) :where(.alook-slide-canvas[data-tone="inverted"]) :where(.alook-slide-cols>.alook-slide-col){background:#fffdf8;border-color:#d9cdb7;box-shadow:inset 0 1px 0 rgb(255 255 255/90%),0 4px 0 #d9cdb7,0 14px 26px -14px rgb(60 45 20/26%)}`,
].join("\n")

const BLOCKED_AT_RULE_RE = /^@(?:import|charset|namespace)\b/i
const CONDITIONAL_AT_RULE_RE = /^@(?:media|supports|container|layer)\b/i
const KEYFRAMES_PRELUDE_RE = /^@(-webkit-)?keyframes\s+([A-Za-z_-][A-Za-z0-9_-]{0,63})$/i
const UNSAFE_PRELUDE_CHAR_RE = /[\\"'{}<>;]/
const DANGEROUS_DECL_RE = /(?:expression\s*\(|behavior\s*:|-moz-binding\s*:|javascript\s*:|vbscript\s*:|@import)/i
const DANGEROUS_VAL_RE = /(?:url|image-set|-webkit-image-set|src|element|cross-fade)\s*\(|https?:|data:|blob:|\/\//i
const MAX_Z_INDEX = 10

function scanQuotedEnd(src: string, start: number): number {
  const quote = src[start]!
  for (let i = start + 1; i < src.length; i++) {
    if (src[i] === "\\" && i + 1 < src.length) { i++; continue }
    if (src[i] === "\n") return -1
    if (src[i] === quote) return i
  }
  return -1
}

function splitCssTopLevel(src: string, sep: ";" | ",", trackBrackets: boolean) {
  const out: Array<{ text: string; balanced: boolean }> = []
  let start = 0, depth = 0, unclosedQuote = false
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!
    if (ch === "\\" && i + 1 < src.length) { i++; continue }
    if (ch === '"' || ch === "'") {
      const end = scanQuotedEnd(src, i)
      if (end < 0) {
        const nl = src.indexOf("\n", i + 1)
        if (nl < 0) { unclosedQuote = true; break }
        out.push({ text: src.slice(start, nl).trim(), balanced: false })
        i = nl
        start = nl + 1
        depth = 0
        continue
      }
      i = end
      continue
    }
    if (ch === "(" || (trackBrackets && ch === "[")) depth++
    else if (ch === ")" || (trackBrackets && ch === "]")) depth = Math.max(0, depth - 1)
    else if (ch === sep && depth === 0) {
      const text = src.slice(start, i).trim()
      if (text) out.push({ text, balanced: true })
      start = i + 1
    }
  }
  const tail = src.slice(start).trim()
  if (tail) out.push({ text: tail, balanced: !unclosedQuote && depth === 0 })
  return out
}

function stripCommentsAndTagBreaks(css: string): string {
  let noComments = ""
  for (let i = 0; i < css.length; ) {
    const start = css.indexOf("/*", i)
    if (start < 0) { noComments += css.slice(i); break }
    noComments += css.slice(i, start)
    const end = css.indexOf("*/", start + 2)
    if (end < 0) break
    i = end + 2
  }
  const cleaned = noComments.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
  const lower = cleaned.toLowerCase()
  let out = ""
  for (let pos = 0; pos < cleaned.length; ) {
    const lt = cleaned.indexOf("<", pos)
    if (lt < 0) { out += cleaned.slice(pos); break }
    out += cleaned.slice(pos, lt)
    if (lower.startsWith("<script", lt) && (lt + 7 >= lower.length || /[\s>/]/.test(lower[lt + 7]!))) {
      const closeTag = lower.indexOf("</script", lt + 7)
      if (closeTag < 0) break
      const closeGt = cleaned.indexOf(">", closeTag + 8)
      pos = closeGt < 0 ? cleaned.length : closeGt + 1
    } else {
      const gt = cleaned.indexOf(">", lt + 1)
      pos = gt < 0 ? lt + 1 : gt + 1
    }
    out += ";"
  }
  return out
}

function unescapeCssForCheck(value: string): string {
  return value.replace(/\\\n/g, "").replace(/\\([0-9a-fA-F]{1,6}[ \t\n]?|[\s\S])/g, (_, esc: string) => {
    if (!/^[0-9a-fA-F]/.test(esc)) return esc
    const code = Number.parseInt(esc.trim(), 16)
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ""
  })
}

function rewriteAnimationRefs(val: string, keyframePrefix: string, declaredKeyframes: ReadonlySet<string>): string {
  if (declaredKeyframes.size === 0) return val
  return val.replace(/[A-Za-z_-][A-Za-z0-9_-]*/g, (ident) => (declaredKeyframes.has(ident) ? `${keyframePrefix}${ident}` : ident))
}

const BLOCKED_GLOBAL_PROPS = new Set(["all", "contain", "isolation", "content-visibility"])
const BLOCKED_ROOT_PROPS = new Set([
  "overflow",
  "overflow-x",
  "overflow-y",
  "overflow-block",
  "overflow-inline",
  "overflow-clip-margin",
  "clip",
  "clip-path",
  "-webkit-clip-path",
])

function sanitizeDeclarations(
  body: string,
  assetBaseUrl: string,
  keyframePrefix: string,
  declaredKeyframes: ReadonlySet<string>,
  isRootScope = false,
): string {
  const parts: string[] = []
  for (const { text: raw, balanced } of splitCssTopLevel(body, ";", false)) {
    if (!balanced) continue
    const colon = raw.indexOf(":")
    if (colon <= 0) continue
    const prop = raw.slice(0, colon).trim()
    const val = raw.slice(colon + 1).trim()
    if (!prop || !val || val.includes("\\") || /[{}]/.test(val) || !/^(?:--[A-Za-z0-9_-]+|-?[a-zA-Z][a-zA-Z0-9-]*)$/.test(prop)) continue
    const lowerProp = prop.toLowerCase()
    if (BLOCKED_GLOBAL_PROPS.has(lowerProp)) continue
    if (isRootScope && BLOCKED_ROOT_PROPS.has(lowerProp)) continue
    if (lowerProp === "position") {
      const clean = val.replace(/!important$/i, "").trim().toLowerCase()
      if (clean !== "static" && clean !== "relative" && clean !== "absolute") continue
    }
    if (lowerProp === "z-index") {
      const clean = val.replace(/!important$/i, "").trim()
      if (clean.toLowerCase() !== "auto" && (!/^-?\d+$/.test(clean) || Math.abs(Number(clean)) > MAX_Z_INDEX)) continue
    }
    if (DANGEROUS_DECL_RE.test(unescapeCssForCheck(`${prop}:${val}`))) continue
    let blocked = false
    let rewrittenVal = val
    let remainder = val
    if (/url\(/i.test(val)) {
      const rewrittenParts: string[] = []
      const remainderParts: string[] = []
      const urlRe = /url\(([^)]*)\)/gi
      let lastIdx = 0
      let match: RegExpExecArray | null
      while ((match = urlRe.exec(val)) !== null) {
        const plain = val.slice(lastIdx, match.index)
        rewrittenParts.push(plain)
        remainderParts.push(plain)
        const name = parseSlideAssetPath(match[1]!.trim().replace(/^["']|["']$/g, "").trim())
        if (!name) {
          blocked = true
          break
        }
        rewrittenParts.push(`url("${buildSlideAssetUrl(name, assetBaseUrl)}")`)
        lastIdx = urlRe.lastIndex
      }
      if (!blocked) {
        const tail = val.slice(lastIdx)
        rewrittenParts.push(tail)
        remainderParts.push(tail)
        rewrittenVal = rewrittenParts.join("")
        remainder = remainderParts.join("")
      }
    }
    if (blocked || /[<>]/.test(rewrittenVal)) continue
    if (DANGEROUS_VAL_RE.test(unescapeCssForCheck(remainder))) continue
    if (lowerProp === "animation" || lowerProp === "animation-name" || lowerProp === "-webkit-animation" || lowerProp === "-webkit-animation-name") {
      rewrittenVal = rewriteAnimationRefs(rewrittenVal, keyframePrefix, declaredKeyframes)
    }
    parts.push(`${prop}:${rewrittenVal}`)
  }
  return parts.join(";")
}

function hasRootSiblingCombinator(sel: string): boolean {
  let parenDepth = 0
  let bracketDepth = 0
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i]!
    if (ch === '"' || ch === "'") {
      const end = scanQuotedEnd(sel, i)
      if (end < 0) return true
      i = end
      continue
    }
    if (ch === "(") { parenDepth++; continue }
    if (ch === ")") { parenDepth = Math.max(0, parenDepth - 1); continue }
    if (ch === "[") { bracketDepth++; continue }
    if (ch === "]") { bracketDepth = Math.max(0, bracketDepth - 1); continue }
    if (parenDepth > 0 || bracketDepth > 0) continue
    if (ch === "+" || ch === "~") return true
    if (/\s/.test(ch)) {
      let j = i + 1
      while (j < sel.length && /\s/.test(sel[j]!)) j++
      const next = sel[j]
      if (next === "+" || next === "~") return true
      return false
    }
  }
  return false
}

function scopeSelectorList(rawSelectors: string, scopeSelector: string): string {
  const out: string[] = []
  for (const { text: sel, balanced } of splitCssTopLevel(rawSelectors, ",", true)) {
    if (!balanced || !sel || /[<>@{}\\]/u.test(sel) || /^[>+~]/.test(sel)) continue
    if (/^(?::root|html|body|:host)$/i.test(sel)) out.push(scopeSelector)
    else if (/^(?::root|html|body|:host)([\s>+~.:[#])/i.test(sel)) {
      if (hasRootSiblingCombinator(sel)) continue
      out.push(sel.replace(/^(?::root|html|body|:host)/i, scopeSelector))
    } else if (/^\.alook-slide-stage(?:$|[\s>+~.:[#])/.test(sel)) {
      if (hasRootSiblingCombinator(sel)) continue
      out.push(`${scopeSelector}${sel}`, `${scopeSelector} ${sel}`)
    } else out.push(`${scopeSelector} ${sel}`)
  }
  return out.join(",")
}

function isSafeConditionalPrelude(prelude: string): boolean {
  if (!CONDITIONAL_AT_RULE_RE.test(prelude) || UNSAFE_PRELUDE_CHAR_RE.test(prelude)) return false
  const unescaped = unescapeCssForCheck(prelude)
  return !DANGEROUS_DECL_RE.test(unescaped) && !DANGEROUS_VAL_RE.test(unescaped)
}

function collectDeclaredKeyframes(css: string): Set<string> {
  const names = new Set<string>()
  for (const m of css.matchAll(/@(?:-webkit-)?keyframes\s+([A-Za-z_-][A-Za-z0-9_-]{0,63})\s*\{/gi)) {
    if (m[1]) names.add(m[1])
  }
  return names
}

function stripSelectorGroupings(sel: string): string | null {
  let out = ""
  let parenDepth = 0
  let bracketDepth = 0
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i]!
    if (ch === "\\" && i + 1 < sel.length) {
      if (parenDepth === 0 && bracketDepth === 0) out += sel.slice(i, i + 2)
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      const end = scanQuotedEnd(sel, i)
      if (end < 0) return null
      i = end
      continue
    }
    if (ch === "(") { parenDepth++; continue }
    if (ch === ")") {
      if (parenDepth === 0) return null
      parenDepth--
      continue
    }
    if (ch === "[") { bracketDepth++; continue }
    if (ch === "]") {
      if (bracketDepth === 0) return null
      bracketDepth--
      continue
    }
    if (parenDepth === 0 && bracketDepth === 0) out += ch
  }
  return parenDepth === 0 && bracketDepth === 0 ? out.trim() : null
}

function targetsRootScope(rawSelectors: string): boolean {
  for (const { text: sel, balanced } of splitCssTopLevel(rawSelectors, ",", true)) {
    if (!balanced) return true
    if (!sel) continue
    const flat = stripSelectorGroupings(sel)
    if (flat === null) return true
    if (/^(?::root|html|body|:host|\.alook-slide-stage)(?:$|[:.[#])/i.test(flat) && !/[\s>+~]/.test(flat)) {
      return true
    }
  }
  return false
}

function processCssBlocks(
  css: string,
  scopeSelector: string,
  assetBaseUrl: string,
  keyframePrefix: string,
  declaredKeyframes: ReadonlySet<string>,
): string {
  interface CssFrame {
    kind: "root" | "keyframes" | "conditional" | "skip"
    prefix: string
    out: string[]
  }
  const stack: CssFrame[] = [{ kind: "root", prefix: "", out: [] }]
  for (let i = 0, len = css.length; i < len; ) {
    while (i < len && /\s/.test(css[i]!)) i++
    if (i >= len) break
    const start = i
    while (i < len && css[i] !== ";" && css[i] !== "{" && css[i] !== "}") {
      if (css[i] === "\\" && i + 1 < len) { i += 2; continue }
      if (css[i] === '"' || css[i] === "'") {
        const end = scanQuotedEnd(css, i)
        if (end >= 0) { i = end + 1; continue }
        const nl = css.indexOf("\n", i + 1)
        i = nl < 0 ? len : nl + 1
        continue
      }
      i++
    }
    if (i >= len) break
    const prelude = css.slice(start, i).trim()
    if (css[i] === ";") {
      i++
      continue
    }
    if (css[i] === "}") {
      i++
      if (stack.length > 1) {
        const done = stack.pop()!
        if (done.kind !== "skip" && done.out.length > 0) {
          stack[stack.length - 1]!.out.push(`${done.prefix}{${done.out.join("\n")}}`)
        }
      }
      continue
    }
    const bodyStart = ++i
    const current = stack[stack.length - 1]!
    if (current.kind === "skip" || !prelude || BLOCKED_AT_RULE_RE.test(prelude)) {
      stack.push({ kind: "skip", prefix: "", out: [] })
      continue
    }
    if (prelude.startsWith("@")) {
      const kfMatch = KEYFRAMES_PRELUDE_RE.exec(prelude)
      if (kfMatch) {
        stack.push({
          kind: "keyframes",
          prefix: `@${kfMatch[1] ?? ""}keyframes ${keyframePrefix}${kfMatch[2]!}`,
          out: [],
        })
      } else if (isSafeConditionalPrelude(prelude)) {
        stack.push({ kind: "conditional", prefix: prelude, out: [] })
      } else {
        stack.push({ kind: "skip", prefix: "", out: [] })
      }
      continue
    }
    let depth = 1
    let sawNestedBrace = false
    for (; i < len && depth > 0; i++) {
      if (css[i] === "\\" && i + 1 < len) { i++; continue }
      if (css[i] === '"' || css[i] === "'") {
        const end = scanQuotedEnd(css, i)
        if (end >= 0) { i = end; continue }
        const nl = css.indexOf("\n", i + 1)
        i = nl < 0 ? len - 1 : nl
        continue
      }
      if (css[i] === "{") {
        depth++
        sawNestedBrace = true
      } else if (css[i] === "}") {
        depth--
      }
    }
    if (depth !== 0) break
    if (sawNestedBrace) continue
    const blockBody = css.slice(bodyStart, Math.max(bodyStart, i - 1))
    const insideKeyframes = current.kind === "keyframes"
    const isRootScope = insideKeyframes || targetsRootScope(prelude)
    const decls = sanitizeDeclarations(blockBody, assetBaseUrl, keyframePrefix, declaredKeyframes, isRootScope)
    if (!decls) continue
    if (insideKeyframes) {
      if (/^(?:from|to|\d+(?:\.\d+)?%)(?:\s*,\s*(?:from|to|\d+(?:\.\d+)?%))*$/i.test(prelude)) {
        current.out.push(`${prelude}{${decls}}`)
      }
    } else {
      const scoped = scopeSelectorList(prelude, scopeSelector)
      if (scoped) current.out.push(`${scoped}{${decls}}`)
    }
  }
  return stack[0]!.out.join("\n")
}

export function scopeSlideThemeCss(rawCss: string, scopeSelector: string, assetBaseUrl: string): string {
  const scope = scopeSelector.trim()
  if (!rawCss || !scope) return ""
  if (utf8ByteLength(rawCss) > SLIDE_THEME_CSS_MAX_BYTES) return ""
  const normalized = rawCss.replace(/\r\n?/g, "\n").replace(/\f/g, "\n")
  const stripped = stripCommentsAndTagBreaks(normalized)
  const scopeToken = /"([A-Za-z0-9_-]{1,32})"/.exec(scope)?.[1] ?? "s"
  const keyframePrefix = `akf-${scopeToken}-`
  return processCssBlocks(stripped, scope, assetBaseUrl, keyframePrefix, collectDeclaredKeyframes(stripped))
}
