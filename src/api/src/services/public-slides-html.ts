import { createHash } from "node:crypto"
import { escapeHtmlText } from "@alook/shared/doc-markdown-ast"
import { PUBLIC_PAGE_TESTIDS } from "@alook/shared/public-share-constants"
import {
  countSlideClicks,
  parseSlideBlocks,
  parseSlideInline,
  parseSlidesDeck,
  resolveSlideImageSrc,
  type SlideBlock,
  type SlideItem,
} from "@alook/shared/slide-markdown"
import { scopeSlideThemeCss } from "@alook/shared/slide-theme-css"
import { PUBLIC_BADGE_CSS, PUBLIC_BADGE_HTML, PUBLIC_BADGE_SCRIPT } from "./public-doc-html"

export interface ApiPublicSlidesHtmlInput {
  token: string
  title: string
  markdown: string
  themeCss?: string
  etag?: string
}

function renderInline(text: string): string {
  return parseSlideInline(text).map((tok) => {
    if (tok.type === "bold") return `<strong>${escapeHtmlText(tok.text)}</strong>`
    if (tok.type === "italic") return `<em>${escapeHtmlText(tok.text)}</em>`
    if (tok.type === "code") return `<code>${escapeHtmlText(tok.text)}</code>`
    if (tok.type === "link") return `<a href="${escapeHtmlText(tok.href)}" target="_blank" rel="noopener noreferrer">${escapeHtmlText(tok.text)}</a>`
    return escapeHtmlText(tok.text)
  }).join("")
}

function renderBlocks(blocks: readonly SlideBlock[], assetBase: string, clicks: boolean, startStep = 0): string {
  let step = startStep
  return blocks.map((b) => {
    if (b.type === "heading") return `<h${b.level}${b.level <= 2 ? ' class="alook-slide-title"' : ""}>${renderInline(b.text)}</h${b.level}>`
    if (b.type === "paragraph") return `<p>${renderInline(b.text)}</p>`
    if (b.type === "list") {
      const tag = b.ordered ? "ol" : "ul"
      return `<${tag}>${b.items.map((item) => `<li class="alook-slide-bullet"${clicks ? ` data-click="${++step}"` : ""}>${renderInline(item)}</li>`).join("")}</${tag}>`
    }
    if (b.type === "quote") return `<blockquote class="alook-slide-quote"><p>${renderInline(b.text)}</p>${b.attribution ? `<cite>${escapeHtmlText(b.attribution)}</cite>` : ""}</blockquote>`
    if (b.type === "code") return `<pre><code>${escapeHtmlText(b.code)}</code></pre>`
    if (b.type === "image") {
      const src = resolveSlideImageSrc(b.src, assetBase)
      return src ? `<figure class="s-fig alook-slide-media"><img src="${escapeHtmlText(src)}" alt="${escapeHtmlText(b.alt)}" loading="lazy" decoding="async"></figure>` : ""
    }
    return ""
  }).join("")
}

function renderSlideHtml(slide: SlideItem, idx: number, assetBase: string): string {
  const blocks = parseSlideBlocks(slide.body)
  const kicker = slide.kicker ? `<div class="s-kicker alook-slide-kicker">${escapeHtmlText(slide.kicker)}</div>` : ""
  const extraClasses = slide.classNames?.length ? ` ${slide.classNames.join(" ")}` : ""
  const classAttr = slide.classNames?.length ? ` data-slide-class="${escapeHtmlText(slide.classNames.join(" "))}"` : ""
  let inner = ""
  if (slide.layout === "split") {
    const imgIdx = blocks.findIndex((b) => b.type === "image")
    const imgBlock = imgIdx >= 0 ? [blocks[imgIdx]!] : []
    inner = `<div class="s-split"><div class="s-copy">${kicker}${renderBlocks(blocks.filter((_, i) => i !== imgIdx), assetBase, slide.clicks)}</div><div class="s-media alook-slide-media">${renderBlocks(imgBlock, assetBase, false)}</div></div>`
  } else if (slide.layout === "two-col") {
    const breakIdx = blocks.findIndex((b) => b.type === "col-break")
    const head = blocks[0]?.type === "heading" ? [blocks[0]] : []
    const rest = blocks.slice(head.length)
    const left = breakIdx >= 0 ? blocks.slice(head.length, breakIdx) : rest.slice(0, Math.ceil(rest.length / 2))
    const right = breakIdx >= 0 ? blocks.slice(breakIdx + 1) : rest.slice(Math.ceil(rest.length / 2))
    const leftCount = slide.clicks ? left.reduce((n, b) => n + (b.type === "list" ? b.items.length : 0), 0) : 0
    inner = `${kicker}${renderBlocks(head, assetBase, false)}<div class="s-cols"><div class="alook-slide-col">${renderBlocks(left, assetBase, slide.clicks, 0)}</div><div class="alook-slide-col">${renderBlocks(right, assetBase, slide.clicks, leftCount)}</div></div>`
  } else {
    inner = `<div class="s-body">${kicker}${renderBlocks(blocks, assetBase, slide.clicks)}</div>`
  }
  return `<section class="slide alook-slide-canvas${extraClasses}" data-idx="${idx}" data-layout="${slide.layout}" data-tone="${slide.tone}" data-clicks="${countSlideClicks(slide)}"${classAttr}${idx === 0 ? ' data-active="true"' : ""}>${inner}</section>`
}

const SLIDES_CSS = `@font-face{font-family:"Caveat";font-style:normal;font-weight:400 700;font-display:swap;src:url("https://alook.ai/fonts/caveat-latin.woff2") format("woff2")}
@font-face{font-family:"DM Sans";font-style:normal;font-weight:400 800;font-display:swap;src:url("https://alook.ai/fonts/dm-sans-600.ttf") format("truetype")}
:root{color-scheme:light dark;--slide-stage-bg:#eee8dc;--slide-bg:#faf6ee;--slide-card-bg:#fffdf8;--slide-ink:#1f1a15;--slide-muted:#5e5446;--slide-border:rgb(31 26 21/12%);--badge-border:rgb(31 26 21/12%);--slide-accent:#3D67A8;--surface:#ffffff;--pill-bg:#F3EFE9;--ink:#1f1a15;--muted:#5e5446;--nav-ink:#1f1a15;--nav-muted:#5e5446;--primary:#2D5BFF;--danger:#d9383a;--shadow:0 2px 10px rgb(31 26 21/9%);--shadow-hover:0 6px 18px rgb(31 26 21/12%)}
@media (prefers-color-scheme:dark){:root{--slide-stage-bg:#0c0d11;--slide-bg:#14161c;--slide-card-bg:#1a1d25;--slide-ink:#eceef4;--slide-muted:#9aa0ad;--slide-border:rgb(255 255 255/12%);--badge-border:rgb(255 255 255/12%);--surface:#222220;--pill-bg:#2C2C29;--ink:#eceef4;--muted:#9aa0ad;--nav-ink:#eceef4;--nav-muted:#9aa0ad;--primary:#6D92FF;--danger:#f16b6d;--shadow:0 6px 20px rgb(0 0 0/55%);--shadow-hover:0 10px 26px rgb(0 0 0/68%)}}
:where([data-theme="alook-light"]){--slide-stage-bg:#e0d5c0;--slide-bg:#faf6ee;--slide-card-bg:#fffdf8;--slide-ink:#1f1a15;--slide-muted:#5a5041;--slide-accent:#3d67a8;--slide-border:#d9cdb7}
:where([data-theme="alook-dark"]){--slide-stage-bg:#000000;--slide-bg:#000000;--slide-card-bg:#0d0d0d;--slide-ink:#ededed;--slide-muted:#9e9e9e;--slide-accent:#5b7cff;--slide-border:rgb(255 255 255/10%)}
:where([data-theme="paper"]){--slide-stage-bg:#eee8dc;--slide-bg:#faf6ee;--slide-card-bg:#fffdf8;--slide-ink:#1f1a15;--slide-muted:#5e5446;--slide-border:rgb(31 26 21/12%)}
:where([data-theme="swiss"]){--slide-stage-bg:#e7e7e5;--slide-bg:#ffffff;--slide-card-bg:#f7f7f5;--slide-ink:#141414;--slide-muted:#595959;--slide-border:rgb(20 20 20/12%)}
:where([data-theme="editorial"]){--slide-stage-bg:#ebe5da;--slide-bg:#f7f2e7;--slide-card-bg:#fdfaf3;--slide-ink:#1b1917;--slide-muted:#625b52;--slide-border:rgb(27 25 23/14%)}
:where([data-theme="noir"]){--slide-stage-bg:#08090c;--slide-bg:#12141a;--slide-card-bg:#1a1d26;--slide-ink:#f2f3f5;--slide-muted:#9aa1b0;--slide-border:rgb(255 255 255/14%)}
:where([data-font="serif"]){--slide-display-font:Georgia,"Times New Roman",serif;--slide-body-font:"DM Sans",ui-sans-serif,system-ui,sans-serif;--slide-h-weight:400;--slide-h-tracking:-0.015em}
:where([data-font="sans"]){--slide-display-font:"DM Sans",ui-sans-serif,system-ui,sans-serif;--slide-body-font:"DM Sans",ui-sans-serif,system-ui,sans-serif;--slide-h-weight:600;--slide-h-tracking:-0.025em}
:where([data-font="mono"]){--slide-display-font:"DM Mono",ui-monospace,Menlo,monospace;--slide-body-font:"DM Mono",ui-monospace,Menlo,monospace;--slide-h-weight:500;--slide-h-tracking:-0.02em}
:where([data-theme="alook-light"][data-font="sans"],[data-theme="alook-dark"][data-font="sans"]){--slide-h-weight:800;--slide-h-tracking:-0.04em}
*{box-sizing:border-box}html,body{height:100%;margin:0;overflow:hidden;background:var(--slide-stage-bg);color:var(--slide-ink);font-family:var(--slide-body-font);-webkit-font-smoothing:antialiased}
.deck{position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:16px 16px 64px;overflow:hidden;background:var(--slide-stage-bg)}
.stage-wrap{position:relative;width:100%;height:100%;display:flex;align-items:center;justify-content:center;min-height:0}
:where(.stage){position:relative;width:960px;height:540px;transform-origin:center center;border-radius:16px;overflow:hidden;border:1px solid var(--slide-border);box-shadow:0 18px 48px rgb(0 0 0/14%);background:var(--slide-bg);flex:none}
:where(.slide){position:absolute;inset:0;padding:56px 64px;display:none;flex-direction:column;justify-content:center;background-color:var(--slide-bg);color:var(--slide-ink);overflow:hidden}
.slide[data-active="true"]{display:flex}
:where(.slide[data-tone="tinted"]){background-color:color-mix(in oklab,var(--slide-accent) 10%,var(--slide-bg))}
:where(.slide[data-tone="inverted"]){background-color:var(--slide-ink);color:var(--slide-bg);--slide-muted:color-mix(in oklab,var(--slide-bg) 72%,transparent);--slide-border:color-mix(in oklab,var(--slide-bg) 18%,transparent)}
:where([data-theme="noir"]) :where(.slide[data-tone="inverted"]){background-color:#f5f3ee;color:#141414;--slide-muted:#525252;--slide-border:rgb(20 20 20/14%)}
:where(.s-kicker){font-size:13px;font-weight:600;letter-spacing:.1em;text-transform:uppercase;color:var(--slide-accent);margin-bottom:14px}
:where(.slide[data-tone="inverted"]) :where(.s-kicker){color:color-mix(in oklab,var(--slide-accent) 72%,white)}
:where(.slide h1,.slide h2,.slide h3){font-family:var(--slide-display-font);font-weight:var(--slide-h-weight,600);letter-spacing:var(--slide-h-tracking,-0.025em);line-height:1.12;margin:0 0 18px}
:where(.slide h1){font-size:52px}:where(.slide h2){font-size:38px}:where(.slide h3){font-size:24px;margin-bottom:12px}
:where(.slide p){font-size:21px;line-height:1.55;margin:0 0 14px;color:var(--slide-muted)}
:where(.slide ul,.slide ol){margin:8px 0 0;padding-left:24px;font-size:21px;line-height:1.6}:where(.slide li){margin-block:8px}.slide li[data-hidden="true"]{opacity:.14}
:where(.slide code){font-family:"DM Mono",ui-monospace,Menlo,monospace;font-size:.86em;padding:2px 6px;border-radius:6px;background:color-mix(in oklab,var(--slide-ink) 8%,transparent)}
:where(.slide pre){margin:12px 0 0;padding:16px 20px;border-radius:12px;border:1px solid var(--slide-border);background:var(--slide-card-bg);font-family:"DM Mono",ui-monospace,Menlo,monospace;font-size:15px;line-height:1.55;overflow:hidden}:where(.slide pre code){background:none;padding:0;border:0;box-shadow:none}
:where(.slide a){color:var(--slide-accent);text-decoration:underline;text-underline-offset:3px}
:where(.slide[data-layout="cover"] .s-body){max-width:780px}:where(.slide[data-layout="cover"] h1){font-size:68px;line-height:1.04}:where(.slide[data-layout="cover"] p){font-size:24px}
:where(.slide[data-layout="quote"] .s-body){max-width:760px;margin:0 auto;text-align:center}:where(.slide[data-layout="quote"] blockquote){margin:0}:where(.slide[data-layout="quote"] blockquote p){font-family:var(--slide-display-font);font-weight:var(--slide-h-weight,600);font-size:40px;line-height:1.25;color:inherit}:where(.slide[data-layout="quote"] cite){display:block;margin-top:20px;font-style:normal;font-size:17px;color:var(--slide-muted)}
.s-split{display:grid;grid-template-columns:1.05fr .95fr;gap:40px;align-items:center;height:100%}.s-media,.s-fig{margin:0;width:100%;height:100%;display:flex;align-items:center;justify-content:center}.s-fig img{max-width:100%;max-height:420px;object-fit:contain;border-radius:12px;border:1px solid var(--slide-border)}
.s-cols{display:grid;grid-template-columns:1fr 1fr;gap:28px;margin-top:12px}
:where([data-theme="alook-light"],[data-theme="alook-dark"]) :where(.slide h1,.slide h2,.slide h3){line-height:1.0}
:where([data-theme="alook-light"],[data-theme="alook-dark"]) :where(.slide[data-layout="cover"] h1){font-size:68px;line-height:.98;letter-spacing:-0.045em}
:where([data-theme="alook-light"],[data-theme="alook-dark"]) :where(.slide h2){font-size:44px;letter-spacing:-0.035em}
:where([data-theme="alook-light"],[data-theme="alook-dark"]) :where(.slide h3){font-size:24px;font-weight:750;letter-spacing:-0.02em}
:where([data-theme="alook-light"],[data-theme="alook-dark"]) :where(.slide h1 em,.slide h2 em,.slide h3 em,.slide blockquote em){font-style:normal;font-family:"Caveat",cursive;font-weight:700;font-size:1.18em;letter-spacing:0;color:var(--slide-accent)}
:where([data-theme="alook-light"],[data-theme="alook-dark"]) :where(.slide[data-layout="quote"] blockquote p){font-weight:800;letter-spacing:-0.03em;font-size:40px;line-height:1.16}
:where([data-theme="alook-light"]) :where(.stage){border:1.5px solid #c9bba1;border-radius:18px;box-shadow:inset 0 2px 0 rgb(255 253 248/88%),0 5px 0 #b9a67e,0 22px 46px -12px rgb(60 45 20/26%)}
:where([data-theme="alook-light"]) :where(.slide){background-color:#faf6ee;background-image:linear-gradient(rgb(188 214 230/62%) 1px,transparent 1px),linear-gradient(90deg,rgb(188 214 230/62%) 1px,transparent 1px);background-size:32px 32px}
:where([data-theme="alook-light"]) :where(.s-kicker){display:inline-flex;align-items:center;gap:7px;width:fit-content;padding:5px 13px;border:0;border-radius:10px 14px 11px 13px/12px 10px 13px 11px;rotate:-1.5deg;transform-origin:left center;background:#dbe6f6;color:#2f5591;font-family:"DM Sans",system-ui,sans-serif;font-size:13px;font-weight:700;text-transform:none;letter-spacing:-0.01em;box-shadow:inset 0 1px 0 rgb(255 255 255/60%),0 1px 0 rgb(60 45 20/8%),0 4px 8px -3px rgb(60 45 20/32%);margin-bottom:18px}
:where([data-theme="alook-light"]) :where(.s-kicker)::before{content:"";width:6px;height:6px;border-radius:999px;background:#3d67a8;flex-shrink:0}
:where([data-theme="alook-light"]) :where(.s-cols>.alook-slide-col){background:#fffdf8;border:1px solid #d9cdb7;border-radius:16px;padding:24px 26px;box-shadow:inset 0 1px 0 rgb(255 255 255/90%),0 4px 0 #d9cdb7,0 14px 26px -14px rgb(60 45 20/26%)}
:where([data-theme="alook-light"]) :where(.slide :not(pre)>code){background:#e3d8c4;color:#1f1a15;border:1.5px solid #c9bba1;border-radius:7px;padding:2px 8px;box-shadow:0 2px 0 #b9a67e;font-family:"DM Mono",ui-monospace,monospace;font-size:.8em;font-weight:500}
:where([data-theme="alook-light"]) :where(.slide pre){background:linear-gradient(180deg,#e4dac9,#f3ecdf);border:0;border-radius:12px;padding:15px 18px;box-shadow:inset 0 2.5px 5px -1px rgb(70 50 25/32%),inset 0 -1px 0 rgb(255 255 255/88%),inset 0 0 0 1px rgb(60 45 20/8%);color:#1f1a15}
:where([data-theme="alook-light"]) :where(.slide li)::marker{color:var(--slide-accent,#3d67a8)}
:where([data-theme="alook-light"]) :where(.slide[data-tone="tinted"]){background-color:#e4eef0}
:where([data-theme="alook-light"]) :where(.slide[data-tone="inverted"]){background-color:#1f1c18;color:#f1e3c2;--slide-muted:#c8bba0;--slide-accent:#78a0dc;--slide-border:#2a2620;background-image:linear-gradient(rgb(241 227 194/7%) 1px,transparent 1px),linear-gradient(90deg,rgb(241 227 194/7%) 1px,transparent 1px)}
:where([data-theme="alook-light"]) :where(.slide[data-tone="inverted"]) :where(.s-kicker){background:#2d2922;color:#f1e3c2;box-shadow:inset 0 1px 0 rgb(255 255 255/12%),0 4px 10px -2px rgb(0 0 0/50%)}
:where([data-theme="alook-light"]) :where(.slide[data-tone="inverted"]) :where(.s-kicker)::before{background:#78a0dc}
:where([data-theme="alook-dark"]) :where(.stage){border:1px solid rgb(91 124 255/34%);border-radius:18px;box-shadow:inset 0 0 28px rgb(91 124 255/10%),0 4px 0 rgb(91 124 255/36%),0 14px 36px rgb(91 124 255/18%),0 24px 60px rgb(0 0 0/88%)}
:where([data-theme="alook-dark"]) :where(.slide){background-color:#000000;background-image:radial-gradient(58% 55% at 88% 10%,rgb(91 124 255/16%),transparent 70%),linear-gradient(rgb(255 255 255/4.5%) 1px,transparent 1px),linear-gradient(90deg,rgb(255 255 255/4.5%) 1px,transparent 1px);background-size:100% 100%,32px 32px,32px 32px}
:where([data-theme="alook-dark"]) :where(.slide h1 em,.slide h2 em,.slide h3 em,.slide blockquote em){color:#7d98ff;text-shadow:0 0 18px rgb(91 124 255/42%)}
:where([data-theme="alook-dark"]) :where(.s-kicker){display:inline-flex;align-items:center;gap:7px;width:fit-content;padding:5px 13px;border:0;border-radius:10px 14px 11px 13px/12px 10px 13px 11px;rotate:-1.5deg;transform-origin:left center;background:#1b2552;color:#d3dcff;font-family:"DM Sans",system-ui,sans-serif;font-size:13px;font-weight:700;text-transform:none;letter-spacing:-0.01em;box-shadow:inset 0 1px 0 rgb(255 255 255/14%),0 0 14px rgb(91 124 255/44%);margin-bottom:18px}
:where([data-theme="alook-dark"]) :where(.s-kicker)::before{content:"";width:6px;height:6px;border-radius:999px;background:#7d98ff;box-shadow:0 0 8px #5b7cff;flex-shrink:0}
:where([data-theme="alook-dark"]) :where(.s-cols>.alook-slide-col){background:radial-gradient(120% 130% at 50% 0%,rgb(91 124 255/13%),transparent 55%),linear-gradient(#15161c,#0b0c0f);border:1px solid rgb(255 255 255/10%);border-radius:16px;padding:24px 26px;box-shadow:inset 0 1px 0 rgb(255 255 255/10%),0 4px 0 rgb(91 124 255/28%),0 14px 28px -12px rgb(91 124 255/26%)}
:where([data-theme="alook-dark"]) :where(.slide :not(pre)>code){background:linear-gradient(#1a1b22,#0f1014);color:#d3dcff;border:1px solid rgb(91 124 255/40%);border-radius:7px;padding:2px 8px;box-shadow:inset 0 0 8px rgb(91 124 255/22%),0 2px 0 rgb(91 124 255/48%);font-family:"DM Mono",ui-monospace,monospace;font-size:.8em}
:where([data-theme="alook-dark"]) :where(.slide pre){background:linear-gradient(180deg,#040405,#15171c);border:0;border-radius:12px;padding:15px 18px;box-shadow:inset 0 4px 6px -2px #000,inset 0 -1px 0 rgb(210 220 240/28%),inset 0 0 0 1px rgb(255 255 255/6%);color:#d3dcff}
:where([data-theme="alook-dark"]) :where(.slide li)::marker{color:#7d98ff}
:where([data-theme="alook-dark"]) :where(.slide[data-tone="tinted"]){background-color:#0b1022}
:where([data-theme="alook-dark"]) :where(.slide[data-tone="inverted"]){background-color:#faf6ee;color:#1f1a15;--slide-muted:#5a5041;--slide-accent:#3d67a8;--slide-border:#d9cdb7;background-image:linear-gradient(rgb(188 214 230/62%) 1px,transparent 1px),linear-gradient(90deg,rgb(188 214 230/62%) 1px,transparent 1px);background-size:32px 32px}
:where([data-theme="alook-dark"]) :where(.slide[data-tone="inverted"]) :where(h1 em,h2 em,h3 em,blockquote em){color:#3d67a8;text-shadow:none}
:where([data-theme="alook-dark"]) :where(.slide[data-tone="inverted"]) :where(.s-kicker){background:#dbe6f6;color:#2f5591;box-shadow:inset 0 1px 0 rgb(255 255 255/60%),0 4px 8px -3px rgb(60 45 20/32%)}
:where([data-theme="alook-dark"]) :where(.slide[data-tone="inverted"]) :where(.s-kicker)::before{background:#3d67a8;box-shadow:none}
:where([data-theme="alook-dark"]) :where(.slide[data-tone="inverted"]) :where(.s-cols>.alook-slide-col){background:#fffdf8;border-color:#d9cdb7;box-shadow:inset 0 1px 0 rgb(255 255 255/90%),0 4px 0 #d9cdb7,0 14px 26px -14px rgb(60 45 20/26%)}
.nav{position:fixed;left:50%;bottom:calc(16px + env(safe-area-inset-bottom));transform:translateX(-50%);z-index:20;display:inline-flex;align-items:center;gap:8px;padding:6px 10px;border-radius:9999px;background:var(--surface);border:1px solid var(--badge-border);box-shadow:var(--shadow)}
.nav>button{width:30px;height:30px;border:0;border-radius:9999px;background:transparent;color:var(--nav-ink);cursor:pointer;display:inline-grid;place-items:center;font-size:15px}.nav>button:hover{background:var(--pill-bg)}.nav>button:disabled{opacity:.35;cursor:default}
.dots{display:inline-flex;align-items:center;gap:5px;padding-inline:4px}.dot{width:6px;height:6px;border-radius:9999px;background:color-mix(in oklab,var(--nav-ink) 22%,transparent);transition:width 150ms,background 150ms;border:0;padding:0;cursor:pointer}.dot[data-active="true"]{width:18px;background:var(--slide-accent)}
.count{font-family:"DM Mono",ui-monospace,monospace;font-size:12px;color:var(--nav-muted);padding-inline:4px;font-variant-numeric:tabular-nums}
${PUBLIC_BADGE_CSS}
@media (prefers-reduced-motion:reduce){.dot,.badge-anchor,.badge-icon-logo,.badge-icon-x{transition:none}}`

const SLIDES_SCRIPT = `(function(){var st=document.getElementById('s-stage'),wr=document.getElementById('s-wrap'),sl=[].slice.call(document.querySelectorAll('.slide')),dt=[].slice.call(document.querySelectorAll('.dot')),pr=document.getElementById('s-prev'),nx=document.getElementById('s-next'),ct=document.getElementById('s-count'),idx=0,step=0,tx=null;function fit(){if(!st||!wr)return;st.style.transform='scale('+Math.max(0.2,Math.min(wr.clientWidth/960,wr.clientHeight/540,1))+')';}function sync(){sl.forEach(function(el,i){el.dataset.active=i===idx?'true':'false';if(i===idx)el.querySelectorAll('[data-click]').forEach(function(li){li.dataset.hidden=Number(li.dataset.click)>step?'true':'false';});});dt.forEach(function(d,i){d.dataset.active=i===idx?'true':'false';});if(ct)ct.textContent=String(idx+1).padStart(2,'0')+' / '+String(sl.length).padStart(2,'0');if(pr)pr.disabled=idx===0&&step===0;if(nx)nx.disabled=idx===sl.length-1&&step>=Number(sl[idx]&&sl[idx].dataset.clicks||0);}function next(){var mc=Number(sl[idx]&&sl[idx].dataset.clicks||0);if(step<mc){step++;sync();return;}if(idx<sl.length-1){idx++;step=0;sync();}}function prev(){if(step>0){step--;sync();return;}if(idx>0){idx--;step=Number(sl[idx]&&sl[idx].dataset.clicks||0);sync();}}if(pr)pr.addEventListener('click',prev);if(nx)nx.addEventListener('click',next);dt.forEach(function(d,i){d.addEventListener('click',function(){idx=i;step=0;sync();});});document.addEventListener('keydown',function(e){if(e.key==='ArrowRight'||e.key===' '){e.preventDefault();next();}else if(e.key==='ArrowLeft'){e.preventDefault();prev();}else if(e.key==='Home'){idx=0;step=0;sync();}else if(e.key==='End'){idx=sl.length-1;step=0;sync();}});if(wr){wr.addEventListener('touchstart',function(e){if(e.touches[0])tx=e.touches[0].clientX;},{passive:true});wr.addEventListener('touchend',function(e){if(tx===null||!e.changedTouches[0])return;var dx=e.changedTouches[0].clientX-tx;tx=null;if(dx<-40)next();else if(dx>40)prev();},{passive:true});}window.addEventListener('resize',fit);fit();sync();})();${PUBLIC_BADGE_SCRIPT}`

function cspHash(content: string): string {
  return `'sha256-${createHash("sha256").update(content, "utf8").digest("base64")}'`
}

const SLIDES_SCRIPT_HASH = cspHash(SLIDES_SCRIPT)

export function renderPublicSlidesResponse(input: ApiPublicSlidesHtmlInput): Response {
  const deck = parseSlidesDeck(input.markdown)
  const assetBase = `/p/${encodeURIComponent(input.token)}/assets`
  const escapedTitle = escapeHtmlText(input.title)
  const slidesHtml = deck.slides.map((s, i) => renderSlideHtml(s, i, assetBase)).join("")
  const dotsHtml = deck.slides.map((_, i) => `<button type="button" class="dot" aria-label="Slide ${i + 1}"${i === 0 ? ' data-active="true"' : ""}></button>`).join("")
  const extraCss: string[] = []
  if (deck.accent) extraCss.push(`:root{--slide-accent:${deck.accent}}`)
  deck.slides.forEach((s, i) => { if (s.accent) extraCss.push(`.slide[data-idx="${i}"]{--slide-accent:${s.accent}}`) })
  const scopedTheme = input.themeCss ? scopeSlideThemeCss(input.themeCss, '[data-slide-scope="public"]', assetBase) : ""
  if (scopedTheme) extraCss.push(scopedTheme)
  const activeTheme = scopedTheme ? "custom" : deck.theme
  const fullCss = extraCss.length > 0 ? `${SLIDES_CSS}\n${extraCss.join("\n")}` : SLIDES_CSS
  const csp = [
    "default-src 'none'",
    `script-src ${SLIDES_SCRIPT_HASH}`,
    `style-src ${cspHash(fullCss)}`,
    "font-src 'self' https://alook.ai",
    "img-src 'self' https: http:",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ")

  const html = `<!doctype html><html lang="en" data-theme="${activeTheme}" data-font="${deck.font}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="strict-origin"><meta name="robots" content="noindex,nofollow"><title>${escapedTitle} · Alook</title><style>${fullCss}</style></head><body><main class="deck alook-slide-stage" data-slide-scope="public" data-testid="${PUBLIC_PAGE_TESTIDS.publicSlidesDeck}" data-theme="${activeTheme}" data-font="${deck.font}"><div id="s-wrap" class="stage-wrap"><div id="s-stage" class="stage alook-slide-card">${slidesHtml}</div></div><nav class="nav" aria-label="Slide navigation"><button id="s-prev" type="button" aria-label="Previous slide">&lsaquo;</button><span class="dots">${dotsHtml}</span><span id="s-count" class="count">01 / ${String(deck.slides.length).padStart(2, "0")}</span><button id="s-next" type="button" aria-label="Next slide">&rsaquo;</button></nav></main>${PUBLIC_BADGE_HTML}<script>${SLIDES_SCRIPT}</script></body></html>`

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-cache",
      "Referrer-Policy": "strict-origin",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": csp,
      ...(input.etag ? { ETag: `"${input.etag}"` } : {}),
    },
  })
}
