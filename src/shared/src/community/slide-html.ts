import { escapeHtmlText } from "./doc-markdown-ast"
import {
  countSlideClicks,
  parseSlideInline,
  parseSlidesDeck,
  partitionSlideBlocks,
  resolveSlideImageSrc,
  type SlideBlock,
  type SlideItem,
} from "./slide-markdown"
import { SLIDE_BUILTIN_THEME_CSS, scopeSlideThemeCss } from "./slide-theme-css"

function renderSlideInlineHtml(text: string): string {
  return parseSlideInline(text).map((tok) => {
    if (tok.type === "bold") return `<strong>${escapeHtmlText(tok.text)}</strong>`
    if (tok.type === "italic") return `<em>${escapeHtmlText(tok.text)}</em>`
    if (tok.type === "code") return `<code>${escapeHtmlText(tok.text)}</code>`
    if (tok.type === "link") return `<a href="${escapeHtmlText(tok.href)}" target="_blank" rel="noopener noreferrer">${escapeHtmlText(tok.text)}</a>`
    return escapeHtmlText(tok.text)
  }).join("")
}

function renderSlideBlocksHtml(
  blocks: readonly SlideBlock[],
  assetBase: string,
  clicks: boolean,
  startStep = 0,
  eagerImages = false,
): string {
  let step = startStep
  const loadingAttr = eagerImages ? ' loading="eager"' : ' loading="lazy"'
  return blocks.map((b) => {
    if (b.type === "heading") return `<h${b.level}${b.level <= 2 ? ' class="alook-slide-title"' : ""}>${renderSlideInlineHtml(b.text)}</h${b.level}>`
    if (b.type === "paragraph") return `<p>${renderSlideInlineHtml(b.text)}</p>`
    if (b.type === "list") {
      const tag = b.ordered ? "ol" : "ul"
      return `<${tag}>${b.items.map((item) => `<li class="alook-slide-bullet"${clicks ? ` data-click="${++step}"` : ""}>${renderSlideInlineHtml(item)}</li>`).join("")}</${tag}>`
    }
    if (b.type === "quote") return `<blockquote class="alook-slide-quote"><p>${renderSlideInlineHtml(b.text)}</p>${b.attribution ? `<cite>${escapeHtmlText(b.attribution)}</cite>` : ""}</blockquote>`
    if (b.type === "code") return `<pre><code>${escapeHtmlText(b.code)}</code></pre>`
    if (b.type === "image") {
      const src = resolveSlideImageSrc(b.src, assetBase)
      return src ? `<figure class="alook-slide-media"><img src="${escapeHtmlText(src)}" alt="${escapeHtmlText(b.alt)}"${loadingAttr} decoding="async"></figure>` : ""
    }
    return ""
  }).join("")
}

export function renderSlideSectionHtml(
  slide: SlideItem,
  idx: number,
  assetBase: string,
  options?: { eagerImages?: boolean },
): string {
  const eager = options?.eagerImages ?? false
  const part = partitionSlideBlocks(slide)
  const kicker = slide.kicker ? `<div class="alook-slide-kicker">${escapeHtmlText(slide.kicker)}</div>` : ""
  const extraClasses = slide.classNames?.length ? ` ${slide.classNames.join(" ")}` : ""
  const classAttr = slide.classNames?.length ? ` data-slide-class="${escapeHtmlText(slide.classNames.join(" "))}"` : ""
  const inner = part.kind === "split"
    ? `<div class="alook-slide-split"><div>${kicker}${renderSlideBlocksHtml(part.copy, assetBase, slide.clicks, 0, eager)}</div><div class="alook-slide-media">${renderSlideBlocksHtml(part.image ? [part.image] : [], assetBase, false, 0, eager)}</div></div>`
    : part.kind === "two-col"
      ? `${kicker}${renderSlideBlocksHtml(part.head, assetBase, false, 0, eager)}<div class="alook-slide-cols"><div class="alook-slide-col">${renderSlideBlocksHtml(part.left, assetBase, slide.clicks, 0, eager)}</div><div class="alook-slide-col">${renderSlideBlocksHtml(part.right, assetBase, slide.clicks, part.leftClicks, eager)}</div></div>`
      : `<div class="alook-slide-body">${kicker}${renderSlideBlocksHtml(part.blocks, assetBase, slide.clicks, 0, eager)}</div>`
  return `<section class="slide alook-slide-canvas${extraClasses}" data-idx="${idx}" data-layout="${slide.layout}" data-tone="${slide.tone}" data-clicks="${countSlideClicks(slide)}"${classAttr}${idx === 0 ? ' data-active="true"' : ""}>${inner}</section>`
}

export interface SlideCoverHtmlInput {
  markdown: string
  themeCss?: string
  title?: string
  assetBase?: string
  caveatFontUrl?: string
  width?: number
  height?: number
}

const SAFE_FONT_URL_RE = /^(?:\/[A-Za-z0-9._~/-]+|https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&*+,;=%-]+)$/

export function renderSlideCoverHtml(input: SlideCoverHtmlInput): string {
  const deck = parseSlidesDeck(input.markdown)
  const firstSlide = deck.slides[0]!
  const assetBase = input.assetBase ?? "/assets"
  const width = input.width ?? 1280
  const height = input.height ?? 800
  const scale = width / 960
  const canvasHeight = height / scale
  const slideHtml = renderSlideSectionHtml(firstSlide, 0, assetBase, { eagerImages: true })
  const scopedTheme = input.themeCss ? scopeSlideThemeCss(input.themeCss, '[data-slide-scope="cover"]', assetBase) : ""
  const activeTheme = scopedTheme ? "custom" : deck.theme
  const cssParts: string[] = []
  if (input.caveatFontUrl && SAFE_FONT_URL_RE.test(input.caveatFontUrl)) {
    cssParts.push(`@font-face{font-family:"Caveat";font-style:normal;font-weight:400 700;font-display:block;src:url("${input.caveatFontUrl}") format("woff2")}`)
  }
  cssParts.push(
    SLIDE_BUILTIN_THEME_CSS,
    `*{box-sizing:border-box}html,body{width:100%;height:100%;margin:0;overflow:hidden;font-family:"DM Sans",ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}`,
    `.cover-stage{position:fixed;inset:0;overflow:hidden;contain:layout style paint;isolation:isolate;background:var(--slide-bg);color:var(--slide-ink);font-family:var(--slide-body-font)}`,
    `.cover-card{position:relative;width:960px;height:${canvasHeight}px;transform:scale(${scale});transform-origin:top left;overflow:hidden;background:var(--slide-bg)}`,
    `.cover-card>.slide{position:absolute;inset:0;display:flex;flex-direction:column;justify-content:center}`,
  )
  if (deck.accent) cssParts.push(`.alook-slide-stage{--slide-accent:${deck.accent}}`)
  if (firstSlide.accent) cssParts.push(`.slide[data-idx="0"]{--slide-accent:${firstSlide.accent}}`)
  if (scopedTheme) cssParts.push(scopedTheme)
  cssParts.push(`[data-slide-scope="cover"]>.cover-card{border:0;border-radius:0;box-shadow:none}`)
  const title = escapeHtmlText(input.title ?? "Alook Slides Cover")
  return `<!doctype html><html lang="en" data-theme="${activeTheme}" data-font="${deck.font}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${cssParts.join("\n")}</style></head><body><main class="alook-slide-stage cover-stage" data-slide-scope="cover" data-theme="${activeTheme}" data-font="${deck.font}"><div class="alook-slide-card cover-card">${slideHtml}</div></main></body></html>`
}
