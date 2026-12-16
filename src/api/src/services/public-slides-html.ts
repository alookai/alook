import { escapeHtmlText } from "@alook/shared/doc-markdown-ast"
import { PUBLIC_PAGE_TESTIDS } from "@alook/shared/public-share-constants"
import {
  countSlideClicks,
  parseSlideInline,
  parseSlidesDeck,
  partitionSlideBlocks,
  resolveSlideImageSrc,
  type SlideBlock,
  type SlideItem,
} from "@alook/shared/slide-markdown"
import { SLIDE_BUILTIN_THEME_CSS, scopeSlideThemeCss } from "@alook/shared/slide-theme-css"
import {
  CAVEAT_FONT_FACE_CSS,
  cspSha256,
  PUBLIC_BADGE_CSS,
  PUBLIC_BADGE_HTML,
  PUBLIC_BADGE_SCRIPT,
} from "./public-doc-html"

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
      return src ? `<figure class="alook-slide-media"><img src="${escapeHtmlText(src)}" alt="${escapeHtmlText(b.alt)}" loading="lazy" decoding="async"></figure>` : ""
    }
    return ""
  }).join("")
}

function renderSlideHtml(slide: SlideItem, idx: number, assetBase: string): string {
  const part = partitionSlideBlocks(slide)
  const kicker = slide.kicker ? `<div class="alook-slide-kicker">${escapeHtmlText(slide.kicker)}</div>` : ""
  const extraClasses = slide.classNames?.length ? ` ${slide.classNames.join(" ")}` : ""
  const classAttr = slide.classNames?.length ? ` data-slide-class="${escapeHtmlText(slide.classNames.join(" "))}"` : ""
  const inner = part.kind === "split"
    ? `<div class="alook-slide-split"><div>${kicker}${renderBlocks(part.copy, assetBase, slide.clicks)}</div><div class="alook-slide-media">${renderBlocks(part.image ? [part.image] : [], assetBase, false)}</div></div>`
    : part.kind === "two-col"
      ? `${kicker}${renderBlocks(part.head, assetBase, false)}<div class="alook-slide-cols"><div class="alook-slide-col">${renderBlocks(part.left, assetBase, slide.clicks, 0)}</div><div class="alook-slide-col">${renderBlocks(part.right, assetBase, slide.clicks, part.leftClicks)}</div></div>`
      : `<div class="alook-slide-body">${kicker}${renderBlocks(part.blocks, assetBase, slide.clicks)}</div>`
  return `<section class="slide alook-slide-canvas${extraClasses}" data-idx="${idx}" data-layout="${slide.layout}" data-tone="${slide.tone}" data-clicks="${countSlideClicks(slide)}"${classAttr}${idx === 0 ? ' data-active="true"' : ""}>${inner}</section>`
}

const SLIDES_CSS = `${CAVEAT_FONT_FACE_CSS}
@font-face{font-family:"DM Sans";font-style:normal;font-weight:400 800;font-display:swap;src:url("https://alook.ai/fonts/dm-sans-600.ttf") format("truetype")}
:root{color-scheme:light dark;--badge-border:rgb(31 26 21/12%);--surface:#ffffff;--pill-bg:#F3EFE9;--ink:#1f1a15;--muted:#5e5446;--nav-ink:#1f1a15;--nav-muted:#5e5446;--primary:#2D5BFF;--danger:#d9383a;--shadow:0 2px 10px rgb(31 26 21/9%);--shadow-hover:0 6px 18px rgb(31 26 21/12%)}
@media (prefers-color-scheme:dark){:root{--badge-border:rgb(255 255 255/12%);--surface:#222220;--pill-bg:#2C2C29;--ink:#eceef4;--muted:#9aa0ad;--nav-ink:#eceef4;--nav-muted:#9aa0ad;--primary:#6D92FF;--danger:#f16b6d;--shadow:0 6px 20px rgb(0 0 0/55%);--shadow-hover:0 10px 26px rgb(0 0 0/68%)}}
${SLIDE_BUILTIN_THEME_CSS}
*{box-sizing:border-box}html,body{height:100%;margin:0;overflow:hidden;font-family:"DM Sans",ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
.deck{position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:16px 16px calc(72px + env(safe-area-inset-bottom));overflow:hidden;contain:layout style paint;isolation:isolate;background:var(--slide-stage-bg);color:var(--slide-ink);font-family:var(--slide-body-font)}
.stage-wrap{position:relative;flex:1;width:100%;min-width:0;min-height:0;display:flex;align-items:center;justify-content:center;z-index:0}
.stage{position:relative;width:960px;height:540px;transform-origin:center center;overflow:hidden;background:var(--slide-bg);flex:none}
.slide{position:absolute;inset:0;display:none;flex-direction:column;justify-content:center}
.slide[data-active="true"]{display:flex}
.nav{position:fixed;left:50%;bottom:calc(16px + env(safe-area-inset-bottom));transform:translateX(-50%);z-index:30;width:max-content;max-width:calc(100vw - 360px);white-space:nowrap;display:inline-flex;align-items:center;gap:8px;padding:6px 10px;border-radius:9999px;background:var(--surface);border:1px solid var(--badge-border);box-shadow:var(--shadow)}
.nav>button{width:30px;height:30px;flex-shrink:0;border:0;border-radius:9999px;background:transparent;color:var(--nav-ink);cursor:pointer;display:inline-grid;place-items:center;font-size:15px}.nav>button:hover{background:var(--pill-bg)}.nav>button:disabled{opacity:.35;cursor:default}
.dots{display:inline-flex;align-items:center;gap:5px;padding:4px 6px;min-width:0;overflow:hidden}.dot{width:6px;height:6px;flex-shrink:0;border-radius:9999px;background:color-mix(in oklab,var(--nav-ink) 22%,transparent);transition:width 150ms,background 150ms;border:0;padding:0;cursor:pointer}.dot[data-active="true"]{width:18px;background:var(--slide-accent)}
.count{font-family:"DM Mono",ui-monospace,monospace;font-size:12px;color:var(--nav-muted);padding-inline:4px;font-variant-numeric:tabular-nums;white-space:nowrap;flex-shrink:0}
${PUBLIC_BADGE_CSS}
@media (max-width:760px){.nav{left:calc(16px + env(safe-area-inset-left));transform:none;max-width:calc(100vw - 32px);height:36px;gap:4px;padding:4px 8px}.nav>button{width:28px;height:28px}.dots{display:none}}
@media (max-height:500px){.deck{padding:8px 12px calc(54px + env(safe-area-inset-bottom))}.nav{bottom:calc(10px + env(safe-area-inset-bottom));height:32px;gap:4px;padding:2px 8px}.nav>button{width:26px;height:26px}.badge-anchor{right:calc(12px + env(safe-area-inset-right));bottom:calc(8px + env(safe-area-inset-bottom))}}
@media (prefers-reduced-motion:reduce){.dot{transition:none}}`

const SLIDES_SCRIPT = `(function(){var st=document.getElementById('s-stage'),wr=document.getElementById('s-wrap'),sl=[].slice.call(document.querySelectorAll('.slide')),dt=[].slice.call(document.querySelectorAll('.dot')),pr=document.getElementById('s-prev'),nx=document.getElementById('s-next'),ct=document.getElementById('s-count'),idx=0,step=0,tx=null;function fit(){if(!st||!wr)return;st.style.transform='scale('+Math.max(0.2,Math.min(wr.clientWidth/960,wr.clientHeight/540))+')';}function sync(){sl.forEach(function(el,i){el.dataset.active=i===idx?'true':'false';if(i===idx)el.querySelectorAll('[data-click]').forEach(function(li){li.dataset.hidden=Number(li.dataset.click)>step?'true':'false';});});dt.forEach(function(d,i){d.dataset.active=i===idx?'true':'false';});if(ct)ct.textContent=String(idx+1).padStart(2,'0')+' / '+String(sl.length).padStart(2,'0');if(pr)pr.disabled=idx===0&&step===0;if(nx)nx.disabled=idx===sl.length-1&&step>=Number(sl[idx]&&sl[idx].dataset.clicks||0);}function next(){var mc=Number(sl[idx]&&sl[idx].dataset.clicks||0);if(step<mc){step++;sync();return;}if(idx<sl.length-1){idx++;step=0;sync();}}function prev(){if(step>0){step--;sync();return;}if(idx>0){idx--;step=Number(sl[idx]&&sl[idx].dataset.clicks||0);sync();}}if(pr)pr.addEventListener('click',prev);if(nx)nx.addEventListener('click',next);dt.forEach(function(d,i){d.addEventListener('click',function(){idx=i;step=0;sync();});});document.addEventListener('keydown',function(e){if(e.key==='ArrowRight'||e.key===' '){e.preventDefault();next();}else if(e.key==='ArrowLeft'){e.preventDefault();prev();}else if(e.key==='Home'){idx=0;step=0;sync();}else if(e.key==='End'){idx=sl.length-1;step=0;sync();}});if(wr){wr.addEventListener('touchstart',function(e){if(e.touches[0])tx=e.touches[0].clientX;},{passive:true});wr.addEventListener('touchend',function(e){if(tx===null||!e.changedTouches[0])return;var dx=e.changedTouches[0].clientX-tx;tx=null;if(dx<-40)next();else if(dx>40)prev();},{passive:true});}window.addEventListener('resize',fit);fit();sync();})();${PUBLIC_BADGE_SCRIPT}`

const SLIDES_SCRIPT_HASH = cspSha256(SLIDES_SCRIPT)

export function renderPublicSlidesResponse(input: ApiPublicSlidesHtmlInput): Response {
  const deck = parseSlidesDeck(input.markdown)
  const assetBase = `/p/${encodeURIComponent(input.token)}/assets`
  const escapedTitle = escapeHtmlText(input.title)
  const slidesHtml = deck.slides.map((s, i) => renderSlideHtml(s, i, assetBase)).join("")
  const dotsHtml = deck.slides.map((_, i) => `<button type="button" class="dot" aria-label="Slide ${i + 1}"${i === 0 ? ' data-active="true"' : ""}></button>`).join("")
  const extraCss: string[] = []
  if (deck.accent) extraCss.push(`.alook-slide-stage{--slide-accent:${deck.accent}}`)
  deck.slides.forEach((s, i) => { if (s.accent) extraCss.push(`.slide[data-idx="${i}"]{--slide-accent:${s.accent}}`) })
  const scopedTheme = input.themeCss ? scopeSlideThemeCss(input.themeCss, '[data-slide-scope="public"]', assetBase) : ""
  if (scopedTheme) extraCss.push(scopedTheme)
  const activeTheme = scopedTheme ? "custom" : deck.theme
  const fullCss = extraCss.length > 0 ? `${SLIDES_CSS}\n${extraCss.join("\n")}` : SLIDES_CSS
  const csp = [
    "default-src 'none'",
    `script-src ${SLIDES_SCRIPT_HASH}`,
    `style-src ${cspSha256(fullCss)}`,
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
