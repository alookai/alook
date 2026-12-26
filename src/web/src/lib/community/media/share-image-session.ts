import {
  createContext,
  destroyContext,
  domToForeignObjectSvg,
  type Options as ModernScreenshotOptions,
} from "modern-screenshot"
import { renderFaceSvg } from "@/lib/avatar/face"
import { webInternalTransport } from "@/lib/alook-sdk"
import { BRAND_CJK_FONT_FAMILY, matchesUnicodeRange } from "@/lib/brand-cjk-font"
import { syncShareStickerFrame } from "./share-sticker-frame"

const SHARE_IMAGE_ASSET_TIMEOUT_MS = 15_000
const SHARE_IMAGE_RENDER_TIMEOUT_MS = 15_000
const SHARE_IMAGE_MAX_ASSET_BYTES = 25 * 1024 * 1024
const SHARE_IMAGE_MAX_SESSION_ASSET_BYTES = 100 * 1024 * 1024
const SHARE_IMAGE_MAX_PEAK_DECODE_DIMENSION = 16_384
const SHARE_IMAGE_MAX_PEAK_DECODE_PIXELS = 64 * 1024 * 1024
const SHARE_IMAGE_MAX_SESSION_OUTPUT_PIXELS = 16 * 1024 * 1024
const SHARE_IMAGE_MAX_STATIC_DIMENSION = 4_096
const SHARE_IMAGE_MAX_STATIC_PIXELS = 4 * 1024 * 1024
const SHARE_IMAGE_MAX_STATIC_ASSET_BYTES = 10 * 1024 * 1024
const SHARE_IMAGE_MAX_SESSION_STATIC_BYTES = 25 * 1024 * 1024
const SHARE_IMAGE_PIXEL_RATIO = 2
const SHARE_IMAGE_JPEG_QUALITY = 0.92
const SHARE_IMAGE_LOSSY_MIN_PIXELS = 16_384
const SHARE_IMAGE_STEP_DOWN_SCALES = [2, 1.5, 1] as const
const STATIC_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"])
const PENDING_SOURCE_SELECTOR = '[data-slot="skeleton"], [data-share-pending="true"]'

const THEME_PROPERTIES = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--destructive-foreground",
  "--warning",
  "--link",
  "--border",
  "--ring",
  "--font-sans",
  "--font-mono",
  "--font-caveat",
  "--font-brand",
  "--code-block-bg",
  "--code-block-fg",
  "--code-block-border",
  "--diagram-surface",
  "--diagram-bg",
  "--diagram-border",
  "--diagram-text",
  "--diagram-line",
  "--radius",
  "--e1",
  "--e2",
] as const

const FROZEN_PROPERTIES = [
  "color",
  "background-color",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "border-top-left-radius",
  "border-top-right-radius",
  "border-bottom-right-radius",
  "border-bottom-left-radius",
  "box-shadow",
  "font-family",
  "font-size",
  "font-style",
  "font-weight",
  "letter-spacing",
  "line-height",
  "text-decoration-color",
  "text-shadow",
] as const

export type ShareImageSessionStage = "source" | "assets" | "fonts" | "freeze" | "rasterize"

export class ShareImageSessionError extends Error {
  constructor(
    readonly stage: ShareImageSessionStage,
    readonly timedOut = false,
    cause?: unknown,
  ) {
    super(`Share image ${timedOut ? "timed out" : "failed"} during ${stage}`)
    this.name = "ShareImageSessionError"
    this.cause = cause
  }
}

export type PreparedShareImageSession = Readonly<{
  markup: string
  assets: ReadonlyMap<string, string | null>
  width: number
  height: number
  backgroundColor: string
  fontEmbedCSS: string
}>

type ShareImageFetch = typeof fetch
type ShareImageFontEmbedder = (node: HTMLElement) => Promise<string>
type ShareImageRasterizer = (
  node: HTMLElement,
  options?: ModernScreenshotOptions,
) => Promise<Blob | null>
type ShareImageAssetTarget = { width: number; height: number }
type ShareImageStaticizer = (
  blob: Blob,
  target: ShareImageAssetTarget,
  signal: AbortSignal,
  budget: ShareImageAssetBudget,
) => Promise<Blob>
type ShareImageStaticizeQueue = <T>(run: () => Promise<T>) => Promise<T>

type PrepareShareImageSessionOptions = {
  fetchAsset?: ShareImageFetch
  getFontCSS?: ShareImageFontEmbedder
  maxSessionAssetBytes?: number
  timeoutMs?: number
  signal?: AbortSignal
  staticizeAsset?: ShareImageStaticizer
  waitForPaint?: () => Promise<void>
}

type CaptureShareImageOptions = {
  timeoutMs?: number
  signal?: AbortSignal
  maxBytes?: number
  scales?: readonly number[]
  waitForPaint?: () => Promise<void>
}

type ShareImageAssetBudget = {
  maxBytes: number
  usedBytes: number
  decodedPixels: number
  staticBytes: number
}

export class ShareImageSessionBudgetError extends Error {
  constructor(readonly limit: string) {
    super(`Share image assets exceed the ${limit} limit`)
    this.name = "ShareImageSessionBudgetError"
  }
}

function abortError(): DOMException {
  return new DOMException("Share image aborted", "AbortError")
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError()
}

function nextPaint(): Promise<void> {
  if (typeof requestAnimationFrame !== "function") return Promise.resolve()
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

async function withDeadline<T>(
  stage: ShareImageSessionStage,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  run: (deadlineSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  throwIfAborted(signal)
  const controller = new AbortController()
  let timedOut = false
  let rejectInterrupted: ((reason: unknown) => void) | null = null
  const abort = () => {
    controller.abort()
    rejectInterrupted?.(abortError())
  }
  signal?.addEventListener("abort", abort, { once: true })
  const interrupted = new Promise<never>((_resolve, reject) => {
    rejectInterrupted = reject
  })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
    rejectInterrupted?.(new ShareImageSessionError(stage, true))
  }, timeoutMs)
  try {
    return await Promise.race([run(controller.signal), interrupted])
  } catch (error) {
    if (signal?.aborted) throw abortError()
    if (timedOut) throw new ShareImageSessionError(stage, true, error)
    if (error instanceof ShareImageSessionError) throw error
    throw new ShareImageSessionError(stage, false, error)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", abort)
    controller.abort()
  }
}

async function waitForPendingElements(
  node: HTMLElement,
  signal: AbortSignal,
): Promise<void> {
  while (node.querySelector(PENDING_SOURCE_SELECTOR)) {
    await new Promise<void>((resolve, reject) => {
      const observer = new MutationObserver(() => {
        if (node.querySelector(PENDING_SOURCE_SELECTOR)) return
        observer.disconnect()
        signal.removeEventListener("abort", abort)
        resolve()
      })
      const abort = () => {
        observer.disconnect()
        reject(abortError())
      }
      observer.observe(node, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-share-pending", "data-slot"],
      })
      signal.addEventListener("abort", abort, { once: true })
      if (!node.querySelector(PENDING_SOURCE_SELECTOR)) {
        observer.disconnect()
        signal.removeEventListener("abort", abort)
        resolve()
      }
    })
  }
}

async function waitForSource(
  node: HTMLElement,
  signal: AbortSignal,
  waitForPaint: () => Promise<void>,
): Promise<void> {
  await waitForPendingElements(node, signal)
  await waitForPaint()
  throwIfAborted(signal)
  await waitForPaint()
}

function imageSource(image: HTMLImageElement): string {
  return image.getAttribute("data-share-image-src") || image.currentSrc || image.getAttribute("src") || ""
}

function imageKind(image: HTMLImageElement): "identity" | "content" {
  return image.hasAttribute("data-avatar-photo-state")
    || image.getAttribute("data-remote-image-kind") === "identity"
    ? "identity"
    : "content"
}

function isOptionalMarkdownImage(image: HTMLImageElement): boolean {
  return imageKind(image) === "content" && image.getAttribute("data-streamdown") === "image"
}

function assetRequest(image: HTMLImageElement):
  | { kind: "url"; cacheKey: string; url: string; credentials: RequestCredentials }
  | { kind: "avatar"; cacheKey: string; identityId: string; credentials: RequestCredentials } {
  const source = imageSource(image)
  if (!source) throw new Error("Image source is missing")
  if (source.startsWith("data:")) return { kind: "url", cacheKey: source, url: source, credentials: "omit" }
  const sourceUrl = new URL(source, window.location.href)
  if (sourceUrl.origin === window.location.origin) {
    return { kind: "url", cacheKey: sourceUrl.href, url: sourceUrl.href, credentials: "same-origin" }
  }
  if (imageKind(image) === "content") {
    return { kind: "url", cacheKey: sourceUrl.href, url: sourceUrl.href, credentials: "omit" }
  }
  const identityId = image.closest<HTMLElement>("[data-share-identity-id]")?.dataset.shareIdentityId
  if (!identityId) throw new Error("External identity has no visible profile id")
  return { kind: "avatar", cacheKey: `avatar:${identityId}:${sourceUrl.href}`, identityId, credentials: "same-origin" }
}

function consumeAssetBytes(budget: ShareImageAssetBudget, byteLength: number): void {
  if (byteLength > budget.maxBytes - budget.usedBytes) {
    throw new ShareImageSessionBudgetError("raw session bytes")
  }
  budget.usedBytes += byteLength
}

function assertPeakDecodeLimits(width: number, height: number): void {
  const pixels = width * height
  if (
    width > SHARE_IMAGE_MAX_PEAK_DECODE_DIMENSION
    || height > SHARE_IMAGE_MAX_PEAK_DECODE_DIMENSION
    || pixels > SHARE_IMAGE_MAX_PEAK_DECODE_PIXELS
  ) {
    throw new ShareImageSessionBudgetError("decoded pixel")
  }
}

function consumeOutputPixels(budget: ShareImageAssetBudget, width: number, height: number): void {
  const pixels = width * height
  if (pixels > SHARE_IMAGE_MAX_SESSION_OUTPUT_PIXELS - budget.decodedPixels) {
    throw new ShareImageSessionBudgetError("decoded pixel")
  }
  budget.decodedPixels += pixels
}

function consumeStaticBytes(budget: ShareImageAssetBudget, byteLength: number): void {
  if (
    byteLength > SHARE_IMAGE_MAX_STATIC_ASSET_BYTES
    || byteLength > SHARE_IMAGE_MAX_SESSION_STATIC_BYTES - budget.staticBytes
  ) {
    throw new ShareImageSessionBudgetError("static image byte")
  }
  budget.staticBytes += byteLength
}

function dataUrlByteLength(dataUrl: string): number {
  const comma = dataUrl.indexOf(",")
  if (comma < 0) throw new Error("Image data URL is malformed")
  const metadata = dataUrl.slice(0, comma).toLowerCase()
  const payload = dataUrl.slice(comma + 1)
  if (metadata.split(";").includes("base64")) {
    let encodedLength = 0
    let last = ""
    let penultimate = ""
    for (let index = 0; index < payload.length; index += 1) {
      const code = payload.charCodeAt(index)
      if (code === 9 || code === 10 || code === 12 || code === 13 || code === 32) continue
      encodedLength += 1
      penultimate = last
      last = payload[index]!
    }
    const padding = last === "=" ? (penultimate === "=" ? 2 : 1) : 0
    return Math.max(0, Math.floor(encodedLength * 3 / 4) - padding)
  }

  let byteLength = 0
  for (let index = 0; index < payload.length; index += 1) {
    const code = payload.charCodeAt(index)
    if (code === 37 && /^[\da-f]{2}$/i.test(payload.slice(index + 1, index + 3))) {
      byteLength += 1
      index += 2
      continue
    }
    const codePoint = payload.codePointAt(index)!
    byteLength += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4
    if (codePoint > 0xffff) index += 1
  }
  return byteLength
}

function parseCssPx(value: string): number {
  const parsed = Number.parseFloat(value)
  return value.endsWith("px") && Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function parseDeclaredCardWidth(source: HTMLElement): number {
  const attrWidth = Number.parseFloat(source.dataset.shareCardWidth ?? "")
  if (Number.isFinite(attrWidth) && attrWidth > 0) return attrWidth
  return parseCssPx(source.style.width)
}

function stripFontQuotes(raw: string): string {
  const trimmed = raw.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, "$1").trim()
  }
  return trimmed.replace(/\\(.)/g, "$1").trim()
}

function parseFontFamilyTokens(fontFamily: string): { raw: string; name: string }[] {
  const tokens: { raw: string; name: string }[] = []
  let current = ""
  let quote: '"' | "'" | null = null
  for (let i = 0; i < fontFamily.length; i += 1) {
    const ch = fontFamily[i]!
    if (quote) {
      current += ch
      if (ch === "\\" && i + 1 < fontFamily.length) {
        current += fontFamily[i + 1]!
        i += 1
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === ",") {
      const raw = current.trim()
      if (raw) tokens.push({ raw, name: stripFontQuotes(raw) })
      current = ""
      continue
    }
    current += ch
  }
  const raw = current.trim()
  if (raw) tokens.push({ raw, name: stripFontQuotes(raw) })
  return tokens
}

function isBrandCjkFamilyName(name: string): boolean {
  return name.toLowerCase() === BRAND_CJK_FONT_FAMILY.toLowerCase()
}

function collectBrandCjkFontRules(
  doc: Document,
  codePoints: ReadonlySet<number>,
): { url: string; style: string; weight: string; unicodeRange: string }[] {
  if (codePoints.size === 0) return []
  const matched = new Map<string, { url: string; style: string; weight: string; unicodeRange: string }>()
  const visit = (rules: CSSRuleList, baseHref: string) => {
    for (const rule of Array.from(rules)) {
      if (typeof CSSFontFaceRule !== "undefined" && rule instanceof CSSFontFaceRule) {
        const style = rule.style
        const family = stripFontQuotes(style.getPropertyValue("font-family"))
        if (!isBrandCjkFamilyName(family)) continue
        const unicodeRange = style.getPropertyValue("unicode-range").trim()
        if (!matchesUnicodeRange(unicodeRange, codePoints)) continue
        const source = /url\(["']?([^\s"')]+)["']?\)/i.exec(style.getPropertyValue("src"))?.[1]
        if (!source) continue
        try {
          const url = new URL(source, baseHref)
          if (url.origin !== doc.location.origin || !url.pathname.endsWith(".woff2")) continue
          if (!matched.has(url.href)) {
            matched.set(url.href, {
              url: url.href,
              style: style.getPropertyValue("font-style").trim() || "normal",
              weight: style.getPropertyValue("font-weight").trim() || "400",
              unicodeRange,
            })
          }
        } catch {
          continue
        }
      } else if ("cssRules" in rule) {
        visit((rule as CSSGroupingRule).cssRules, baseHref)
      }
    }
  }
  for (const sheet of Array.from(doc.styleSheets)) {
    try {
      visit(sheet.cssRules, sheet.href || doc.location.href)
    } catch {
      continue
    }
  }
  return [...matched.values()]
}

async function embedMatchedBrandCjkFonts(
  doc: Document,
  codePoints: ReadonlySet<number>,
  fetchAsset: ShareImageFetch,
  signal: AbortSignal,
): Promise<string[]> {
  const rules = collectBrandCjkFontRules(doc, codePoints)
  if (rules.length === 0) return []
  const embedded = await Promise.all(rules.map(async (rule) => {
    const response = await fetchAsset(rule.url, { credentials: "omit", cache: "force-cache", signal })
    throwIfAborted(signal)
    if (!response.ok) return ""
    const buffer = await response.arrayBuffer()
    throwIfAborted(signal)
    const dataUrl = await blobToDataUrl(new Blob([buffer], { type: "font/woff2" }), signal)
    const rangeDecl = rule.unicodeRange ? `;unicode-range:${rule.unicodeRange}` : ""
    return `@font-face{font-family:${JSON.stringify(BRAND_CJK_FONT_FAMILY)};font-style:${rule.style};font-weight:${rule.weight};font-display:swap;src:url(${dataUrl}) format("woff2")${rangeDecl}}`
  }))
  return embedded.filter(Boolean)
}

async function extractFontEmbedCSS(
  card: HTMLElement,
  fetchAsset: ShareImageFetch,
  signal: AbortSignal,
): Promise<string> {
  const originalFamilies = new Map<HTMLElement, string>()
  const cjkCodePoints = new Set<number>()
  for (const element of [card, ...card.querySelectorAll<HTMLElement>("*")]) {
    const family = element.style.fontFamily
    if (!family) continue
    const tokens = parseFontFamilyTokens(family)
    const cjkIndex = tokens.findIndex((token) => isBrandCjkFamilyName(token.name))
    if (cjkIndex < 0) continue
    originalFamilies.set(element, family)
    for (const child of Array.from(element.childNodes)) {
      if (child.nodeType !== Node.TEXT_NODE) continue
      for (const ch of child.textContent ?? "") {
        const cp = ch.codePointAt(0)
        if (cp === undefined) continue
        if (cjkIndex === 0 ? !/\s/.test(ch) : cp > 0x00ff) {
          cjkCodePoints.add(cp)
        }
      }
    }
    const withoutCjk = tokens.filter((token) => !isBrandCjkFamilyName(token.name)).map((token) => token.raw).join(", ")
    element.style.fontFamily = withoutCjk
  }

  try {
    const context = await createContext(card, {
      autoDestruct: false,
      fetch: { bypassingCache: false },
      filter: (node) => !(node instanceof Element && node.tagName === "IMG"),
    })
    let baseCss = ""
    try {
      await domToForeignObjectSvg(context)
      baseCss = [...context.fontCssTexts.values()].join("\n")
    } finally {
      destroyContext(context)
    }
    const cjkCss = await embedMatchedBrandCjkFonts(card.ownerDocument, cjkCodePoints, fetchAsset, signal)
    return [baseCss, ...cjkCss].filter(Boolean).join("\n")
  } finally {
    for (const [element, family] of originalFamilies) {
      element.style.fontFamily = family
    }
  }
}

function assetTarget(image: HTMLImageElement): ShareImageAssetTarget {
  const rect = image.getBoundingClientRect()
  const deferredSource = image.hasAttribute("data-share-image-src") && !image.getAttribute("src")
  if (imageKind(image) === "content" && deferredSource) {
    // A deferred prepare-mode `<img>` (no `src` yet, using `data-share-image-src`)
    // lays out as its broken-image/alt-text box when width/height metadata are omitted,
    // which would shrink the staticized image to a tiny thumbnail. Derive the target from
    // CSS max-height and the containing message column (or card) width instead.
    const style = getComputedStyle(image)
    const maxHeight = parseCssPx(style.maxHeight)
    const containerWidth = Math.max(
      parseCssPx(style.maxWidth),
      image.closest<HTMLElement>("[data-share-content-column], [data-share-body-id], [data-share-card-source], [data-share-card]")?.getBoundingClientRect().width ?? 0,
    )
    const widthCss = Math.max(rect.width, containerWidth)
    const heightCss = Math.max(rect.height, maxHeight)
    return {
      width: widthCss > 0 ? Math.ceil(widthCss * SHARE_IMAGE_PIXEL_RATIO) : 0,
      height: heightCss > 0 ? Math.ceil(heightCss * SHARE_IMAGE_PIXEL_RATIO) : 0,
    }
  }
  return {
    width: Math.max(0, Math.ceil(rect.width * SHARE_IMAGE_PIXEL_RATIO)),
    height: Math.max(0, Math.ceil(rect.height * SHARE_IMAGE_PIXEL_RATIO)),
  }
}

function mergeAssetTarget(
  targets: Map<string, ShareImageAssetTarget>,
  cacheKey: string,
  target: ShareImageAssetTarget,
): void {
  const current = targets.get(cacheKey)
  targets.set(cacheKey, {
    width: Math.max(current?.width ?? 0, target.width),
    height: Math.max(current?.height ?? 0, target.height),
  })
}

function staticImageSize(
  sourceWidth: number,
  sourceHeight: number,
  target: ShareImageAssetTarget,
): ShareImageAssetTarget {
  const targetWidth = target.width > 0 ? target.width : SHARE_IMAGE_MAX_STATIC_DIMENSION
  const targetHeight = target.height > 0 ? target.height : SHARE_IMAGE_MAX_STATIC_DIMENSION
  const scale = Math.min(
    1,
    targetWidth / sourceWidth,
    targetHeight / sourceHeight,
    SHARE_IMAGE_MAX_STATIC_DIMENSION / sourceWidth,
    SHARE_IMAGE_MAX_STATIC_DIMENSION / sourceHeight,
    Math.sqrt(SHARE_IMAGE_MAX_STATIC_PIXELS / (sourceWidth * sourceHeight)),
  )
  return {
    width: Math.max(1, Math.floor(sourceWidth * scale)),
    height: Math.max(1, Math.floor(sourceHeight * scale)),
  }
}

function canvasHasTransparency(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
): boolean {
  if (typeof context.getImageData !== "function") return true
  const { data } = context.getImageData(0, 0, width, height)
  for (let index = 3; index < data.length; index += 4) {
    if (data[index]! < 255) return true
  }
  return false
}

function canvasToStaticBlob(
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
  preferJpeg: boolean,
): Promise<Blob> {
  throwIfAborted(signal)
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (blob?: Blob | null, error?: unknown) => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", abort)
      if (error) reject(error)
      else if (!blob || blob.size === 0) reject(new Error("Static image encoder returned no image"))
      else resolve(blob)
    }
    const abort = () => finish(undefined, abortError())
    signal.addEventListener("abort", abort, { once: true })
    try {
      if (preferJpeg) {
        canvas.toBlob((blob) => finish(blob), "image/jpeg", SHARE_IMAGE_JPEG_QUALITY)
      } else {
        canvas.toBlob((blob) => finish(blob), "image/png")
      }
    } catch (error) {
      finish(undefined, error)
    }
  })
}

async function staticizeImage(
  image: HTMLImageElement | ImageBitmap,
  target: ShareImageAssetTarget,
  signal: AbortSignal,
  budget: ShareImageAssetBudget,
  options: { sourceMimeType?: string; allowLossy?: boolean } = {},
): Promise<Blob> {
  throwIfAborted(signal)
  const loaded = image instanceof HTMLImageElement
  const width = loaded ? image.naturalWidth : image.width
  const height = loaded ? image.naturalHeight : image.height
  if (width <= 0 || height <= 0) throw new Error("Decoded image has no pixels")
  if (!loaded) assertPeakDecodeLimits(width, height)
  const size = staticImageSize(width, height, target)
  const canvas = document.createElement("canvas")
  canvas.width = size.width
  canvas.height = size.height
  try {
    const context = canvas.getContext("2d")
    if (!context) throw new Error("Static image canvas is unavailable")
    context.drawImage(image, 0, 0, size.width, size.height)
    const preferJpeg = Boolean(
      options.allowLossy && (
        options.sourceMimeType === "image/jpeg"
        || (
          size.width * size.height >= SHARE_IMAGE_LOSSY_MIN_PIXELS
          && !canvasHasTransparency(context, size.width, size.height)
        )
      ),
    )
    const blob = await canvasToStaticBlob(canvas, signal, preferJpeg)
    consumeOutputPixels(budget, size.width, size.height)
    return blob
  } finally {
    canvas.width = 0
    canvas.height = 0
  }
}

function loadedImageSources(source: HTMLElement): Map<string, HTMLImageElement> {
  const images = new Map<string, HTMLImageElement>()
  for (const image of document.querySelectorAll<HTMLImageElement>("img")) {
    if (source.contains(image) || image.closest("[data-share-detached-tree], [data-share-card]")) continue
    if (!image.complete || image.naturalWidth <= 0 || image.naturalHeight <= 0) continue
    const url = imageSource(image)
    if (url) images.set(new URL(url, window.location.href).href, image)
  }
  return images
}

async function staticizeImageBlob(
  blob: Blob,
  target: ShareImageAssetTarget,
  signal: AbortSignal,
  budget: ShareImageAssetBudget,
): Promise<Blob> {
  throwIfAborted(signal)
  if (typeof createImageBitmap !== "function") {
    throw new Error("Static image decoding is unavailable")
  }
  const bitmap = await createImageBitmap(blob)
  try {
    return await staticizeImage(bitmap, target, signal, budget, {
      sourceMimeType: blob.type,
      allowLossy: blob.type !== "image/gif",
    })
  } finally {
    bitmap.close()
  }
}

async function dataUrlBlob(dataUrl: string, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(dataUrl, { signal })
  if (!response.ok) throw new Error("Image data URL could not be read")
  return response.blob()
}

async function readImageResponse(
  response: Response,
  signal: AbortSignal,
  budget: ShareImageAssetBudget,
): Promise<Blob> {
  if (!response.ok) throw new Error(`Image request returned ${response.status}`)
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase()
  if (!contentType?.startsWith("image/") || contentType === "image/svg+xml") {
    throw new Error("Image request returned an unsupported content type")
  }
  const declaredSize = Number(response.headers.get("content-length") ?? "0")
  if (Number.isFinite(declaredSize) && declaredSize > SHARE_IMAGE_MAX_ASSET_BYTES) {
    throw new Error("Image response is too large")
  }
  if (!response.body) {
    const blob = await response.blob()
    if (blob.size > SHARE_IMAGE_MAX_ASSET_BYTES) throw new Error("Image response is too large")
    consumeAssetBytes(budget, blob.size)
    return blob.type ? blob : new Blob([blob], { type: contentType })
  }

  const reader = response.body.getReader()
  const abort = () => {
    void reader.cancel(abortError()).catch(() => undefined)
  }
  signal.addEventListener("abort", abort, { once: true })
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      throwIfAborted(signal)
      const result = await reader.read()
      throwIfAborted(signal)
      if (result.done) break
      size += result.value.byteLength
      if (size > SHARE_IMAGE_MAX_ASSET_BYTES) {
        await reader.cancel()
        throw new Error("Image response is too large")
      }
      try {
        consumeAssetBytes(budget, result.value.byteLength)
      } catch (error) {
        void reader.cancel(error).catch(() => undefined)
        throw error
      }
      chunks.push(result.value)
    }
  } finally {
    signal.removeEventListener("abort", abort)
    reader.releaseLock()
  }
  const bytes = new ArrayBuffer(size)
  const view = new Uint8Array(bytes)
  let offset = 0
  for (const chunk of chunks) {
    view.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new Blob([bytes], { type: contentType })
}

function blobToDataUrl(blob: Blob, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    const abort = () => {
      reader.abort()
      reject(abortError())
    }
    reader.addEventListener("load", () => {
      signal.removeEventListener("abort", abort)
      if (typeof reader.result === "string") resolve(reader.result)
      else reject(new Error("Image bytes could not be encoded"))
    }, { once: true })
    reader.addEventListener("error", () => {
      signal.removeEventListener("abort", abort)
      reject(reader.error ?? new Error("Image bytes could not be read"))
    }, { once: true })
    signal.addEventListener("abort", abort, { once: true })
    reader.readAsDataURL(blob)
  })
}

function decodeDataUrl(dataUrl: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    let settled = false
    const finish = (error?: unknown) => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", abort)
      image.onload = null
      image.onerror = null
      if (error) reject(error)
      else resolve()
    }
    const abort = () => finish(abortError())
    image.onload = () => {
      if (image.naturalWidth <= 0 || image.naturalHeight <= 0) {
        finish(new Error("Decoded image has no pixels"))
        return
      }
      Promise.resolve(image.decode?.()).then(
        () => finish(),
        (error) => finish(error),
      )
    }
    image.onerror = () => finish(new Error("Image bytes could not be decoded"))
    signal.addEventListener("abort", abort, { once: true })
    image.src = dataUrl
  })
}

async function encodeStaticImage(blob: Blob, signal: AbortSignal, budget: ShareImageAssetBudget): Promise<string> {
  if (!STATIC_IMAGE_MIME_TYPES.has(blob.type)) {
    throw new Error("Static image encoder returned an unsupported image type")
  }
  consumeStaticBytes(budget, blob.size)
  const dataUrl = await blobToDataUrl(blob, signal)
  await decodeDataUrl(dataUrl, signal)
  return dataUrl
}

function findReusableLoadedImage(
  image: HTMLImageElement,
  cacheKey: string,
  target: ShareImageAssetTarget,
  loadedImages: Map<string, HTMLImageElement>,
): { key: string; element: HTMLImageElement } | null {
  const exact = loadedImages.get(cacheKey)
  if (exact) return { key: cacheKey, element: exact }
  const thumbnailSource = image.getAttribute("data-share-image-thumbnail-src")
  if (!thumbnailSource) return null
  try {
    const thumbnailKey = new URL(thumbnailSource, window.location.href).href
    const loadedThumb = loadedImages.get(thumbnailKey)
    if (!loadedThumb) return null
    const coversWidth = target.width <= 0 || loadedThumb.naturalWidth >= target.width
    const coversHeight = target.height <= 0 || loadedThumb.naturalHeight >= target.height
    if (coversWidth && coversHeight) {
      return { key: thumbnailKey, element: loadedThumb }
    }
  } catch {
    return null
  }
  return null
}

async function resolveImage(
  image: HTMLImageElement,
  fetchAsset: ShareImageFetch,
  sessionSignal: AbortSignal,
  timeoutMs: number,
  assetCache: Map<string, Promise<string>>,
  assetTargets: Map<string, ShareImageAssetTarget>,
  budget: ShareImageAssetBudget,
  staticizeAsset: ShareImageStaticizer,
  enqueueStaticize: ShareImageStaticizeQueue,
  loadedImages: Map<string, HTMLImageElement>,
): Promise<string | null> {
  const kind = imageKind(image)
  const optionalMarkdown = isOptionalMarkdownImage(image)
  try {
    const source = imageSource(image)
    if (!source) throw new Error("Image source is missing")
    const cacheKey = new URL(source, window.location.href).href
    const target = assetTargets.get(cacheKey) ?? assetTarget(image)
    const reusable = findReusableLoadedImage(image, cacheKey, target, loadedImages)
    if (reusable) {
      const pixelKey = `pixels:${reusable.key}`
      let pixels = assetCache.get(pixelKey)
      if (!pixels) {
        pixels = enqueueStaticize(() => withDeadline("assets", timeoutMs, sessionSignal, async (staticSignal) => {
          const blob = await staticizeImage(reusable.element, target, staticSignal, budget, {
            allowLossy: kind === "content",
          })
          return encodeStaticImage(blob, staticSignal, budget)
        }))
        assetCache.set(pixelKey, pixels)
      }
      try {
        return await pixels
      } catch (error) {
        const cause = error instanceof ShareImageSessionError ? error.cause : error
        if (!(cause instanceof DOMException && cause.name === "SecurityError")) throw error
      }
    }
    const request = assetRequest(image)
    const cached = assetCache.get(request.cacheKey)
    if (cached) return await cached
    const pending = (async () => {
      const blob = await withDeadline("assets", timeoutMs, sessionSignal, async (fetchSignal) => {
        if (request.kind === "url" && request.url.startsWith("data:")) {
          consumeAssetBytes(budget, dataUrlByteLength(request.url))
          return dataUrlBlob(request.url, fetchSignal)
        }
        const fetchOpts = { credentials: request.credentials, redirect: "error" as const, signal: fetchSignal }
        const response = request.kind === "avatar"
          ? await webInternalTransport.fetchShareImageAvatar(request.identityId, fetchAsset, fetchOpts)
          : await fetchAsset(request.url, fetchOpts)
        return readImageResponse(response, fetchSignal, budget)
      })
      return enqueueStaticize(() => withDeadline("assets", timeoutMs, sessionSignal, async (staticSignal) => {
        const staticBlob = await staticizeAsset(blob, target, staticSignal, budget)
        return encodeStaticImage(staticBlob, staticSignal, budget)
      }))
    })()
    assetCache.set(request.cacheKey, pending)
    return await pending
  } catch (error) {
    if (sessionSignal.aborted) throw abortError()
    const cause = error instanceof ShareImageSessionError ? error.cause : error
    if (cause instanceof ShareImageSessionBudgetError) {
      if (error instanceof ShareImageSessionError) throw error
      throw new ShareImageSessionError("assets", false, cause)
    }
    if (kind === "identity") return null
    if (optionalMarkdown) return null
    if (error instanceof ShareImageSessionError) throw error
    throw new ShareImageSessionError("assets", false, error)
  }
}

function markdownImageFallbackLabel(image: HTMLImageElement): string {
  const alt = image.getAttribute("alt")?.trim()
  if (alt) return alt
  const raw = imageSource(image)
  if (raw) {
    try {
      const parsed = new URL(raw, window.location.href)
      if (parsed.hostname) return parsed.hostname
    } catch {
      // fall through
    }
  }
  return "External image"
}

function replaceMarkdownImageWithFallback(image: HTMLImageElement): void {
  const doc = image.ownerDocument
  const chip = doc.createElement("span")
  chip.dataset.shareImageFallback = "unavailable"
  chip.textContent = `[Image: ${markdownImageFallbackLabel(image)}]`
  chip.style.cssText = [
    "display:inline-flex",
    "align-items:center",
    "gap:6px",
    "max-width:100%",
    "padding:4px 10px",
    "border-radius:8px",
    "border:1px solid var(--border)",
    "background:var(--muted)",
    "color:var(--muted-foreground)",
    "font-size:12px",
    "line-height:1.4",
  ].join(";")
  const wrapper = image.closest<HTMLElement>('[data-streamdown="image-wrapper"]')
  if (wrapper) {
    wrapper.replaceWith(chip)
    return
  }
  image.replaceWith(chip)
}

function replaceIdentityWithFallback(image: HTMLImageElement): void {
  const identityRoot = image.closest<HTMLElement>("[data-share-identity-id]")
  const fallbackRoot = image.closest<HTMLElement>("[data-avatar-kind], [role=img]")
    ?? identityRoot
  const seed = identityRoot?.dataset.shareIdentityId
    || fallbackRoot?.getAttribute("aria-label")
    || imageSource(image)
  const replacement = image.ownerDocument.createElement("span")
  replacement.dataset.shareIdentityFallback = "beam"
  replacement.setAttribute("aria-hidden", "true")
  replacement.style.cssText = "display:inline-flex;width:100%;height:100%;overflow:hidden;border-radius:inherit"
  replacement.innerHTML = renderFaceSvg(seed)
  if (fallbackRoot) {
    fallbackRoot.replaceChildren(replacement)
    fallbackRoot.dataset.avatarKind = "beam"
    return
  }
  const rect = image.getBoundingClientRect()
  replacement.style.width = `${rect.width}px`
  replacement.style.height = `${rect.height}px`
  image.replaceWith(replacement)
}

function installImageBytes(image: HTMLImageElement, dataUrl: string): void {
  image.removeAttribute("data-share-image-src")
  image.src = dataUrl
  image.removeAttribute("srcset")
  image.removeAttribute("crossorigin")
  image.removeAttribute("loading")
  image.style.opacity = "1"
  image.dataset.shareByteBacked = "true"
  image.dataset.remoteImageState = "ready"
  const frame = image.closest<HTMLElement>(
    "[data-remote-image-frame], [data-streamdown=image-wrapper], [data-avatar-kind]",
  )
  if (!frame) return
  frame.dataset.remoteImageState = "ready"
  for (const placeholder of frame.querySelectorAll("[data-remote-image-placeholder]")) {
    placeholder.remove()
  }
  for (const status of frame.querySelectorAll(':scope > [role="status"]')) status.remove()
}

function unclipScrollContainer(element: HTMLElement, important = false): void {
  if (important) {
    element.style.setProperty("max-height", "none", "important")
    element.style.setProperty("overflow", "visible", "important")
  } else {
    element.style.maxHeight = "none"
    element.style.overflow = "visible"
  }
  element.style.maskImage = "none"
  element.style.setProperty("-webkit-mask-image", "none")
}

function freezeTree(root: HTMLElement): { width: number; height: number; backgroundColor: string } {
  for (const hiddenControl of root.querySelectorAll<HTMLElement>(
    '[data-slot="message-block-action-bar-overlay"], [data-slot="message-block-action-bar-sticky"], [data-slot="scroll-area-scrollbar"]',
  )) {
    hiddenControl.remove()
  }
  for (const codeBody of root.querySelectorAll<HTMLElement>('[data-streamdown="code-block-body"]')) {
    unclipScrollContainer(codeBody, true)
  }
  for (const mermaidViewport of root.querySelectorAll<HTMLElement>('[data-streamdown="mermaid"]')) {
    unclipScrollContainer(mermaidViewport)
  }
  const tables = [...root.querySelectorAll<HTMLTableElement>("table")]
  for (const table of tables) {
    const body = table.closest<HTMLElement>("[data-share-body-id]")
    const maxCellWidth = (body ?? root).clientWidth
    table.style.tableLayout = "auto"
    table.style.width = "100%"
    table.style.maxWidth = "100%"
    if (body) {
      body.style.maxHeight = "none"
      body.style.webkitLineClamp = "unset"
      body.style.display = "block"
      body.style.overflow = "visible"
    }
    let ancestor: HTMLElement | null = table.parentElement
    while (ancestor && ancestor !== root) {
      unclipScrollContainer(ancestor)
      if (ancestor.dataset.slot === "scroll-area-content") {
        ancestor.style.minWidth = "0"
        ancestor.style.width = "100%"
        ancestor.style.maxWidth = "100%"
      }
      if (ancestor === body) break
      ancestor = ancestor.parentElement
    }
    for (const cell of table.querySelectorAll<HTMLElement>("th, td")) {
      if (cell.firstElementChild instanceof HTMLElement && cell.firstElementChild.hasAttribute("data-share-table-cell")) {
        continue
      }
      const content = document.createElement("div")
      content.setAttribute("data-share-table-cell", "")
      content.style.cssText = `min-width:0;max-width:${maxCellWidth}px;white-space:normal;overflow-wrap:anywhere;word-break:normal`
      while (cell.firstChild) content.appendChild(cell.firstChild)
      cell.appendChild(content)
    }
  }
  const initialRect = root.getBoundingClientRect()
  if (initialRect.width <= 0 || initialRect.height <= 0) throw new Error("Share card has no layout")
  const rootStyle = getComputedStyle(root)
  for (const property of THEME_PROPERTIES) {
    const value = rootStyle.getPropertyValue(property).trim()
    if (value) root.style.setProperty(property, value)
  }

  const elements = [root, ...root.querySelectorAll<HTMLElement>("*")]
  for (const element of elements) {
    if (element.closest("[data-share-sticker-frame]")) continue
    const computed = getComputedStyle(element)
    for (const property of FROZEN_PROPERTIES) {
      const value = computed.getPropertyValue(property)
      if (value) element.style.setProperty(property, value)
    }
    element.style.setProperty("animation", "none", "important")
    element.style.setProperty("transition", "none", "important")
    element.style.setProperty("caret-color", "transparent")
  }

  const explicitAttrWidth = Number.parseFloat(root.dataset.shareCardWidth ?? "")
  const finalRect = root.getBoundingClientRect()
  const finalWidth = Number.isFinite(explicitAttrWidth) && explicitAttrWidth > 0
    ? Math.ceil(explicitAttrWidth)
    : Math.ceil(Math.max(root.offsetWidth, finalRect.width, parseDeclaredCardWidth(root)))
  const finalHeight = Math.ceil(Math.max(root.offsetHeight, root.scrollHeight, finalRect.height))
  root.style.width = `${finalWidth}px`
  root.style.height = `${finalHeight}px`
  root.style.minWidth = `${finalWidth}px`
  root.style.maxWidth = `${finalWidth}px`
  root.style.boxSizing = "border-box"

  const isSticker = root.hasAttribute("data-share-sticker")
  if (isSticker) {
    syncShareStickerFrame(root, finalWidth, finalHeight)
  }
  root.dataset.shareSessionState = "ready"
  return {
    width: finalWidth,
    height: finalHeight,
    backgroundColor: isSticker
      ? "transparent"
      : rootStyle.getPropertyValue("--card").trim() || rootStyle.backgroundColor,
  }
}

function mountDetached(source: HTMLElement): { host: HTMLDivElement; card: HTMLElement } {
  const measuredWidth = source.offsetWidth
    || parseDeclaredCardWidth(source)
    || source.getBoundingClientRect().width
  const host = document.createElement("div")
  host.dataset.shareDetachedTree = "true"
  host.setAttribute("aria-hidden", "true")
  host.style.cssText = [
    "position:fixed",
    "left:-10000px",
    "top:0",
    `width:${Math.max(1, Math.ceil(measuredWidth))}px`,
    "pointer-events:none",
    "opacity:0",
    "z-index:-1",
  ].join(";")
  const card = source.cloneNode(true) as HTMLElement
  host.appendChild(card)
  document.body.appendChild(host)
  return { host, card }
}

const GENERIC_FONT_FAMILIES = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
  "emoji",
  "math",
  "fangsong",
  "depends on user agent",
])

function primaryFontFamilyFromCss(fontFamily: string): string {
  const trimmed = fontFamily.trim()
  if (!trimmed || /^var\(/i.test(trimmed)) return ""
  const match = trimmed.match(/^(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^,]+))/)
  if (!match) return ""
  const raw = match[1] ?? match[2] ?? match[3] ?? ""
  const family = raw.replace(/\\(.)/g, "$1").trim()
  if (!family || GENERIC_FONT_FAMILIES.has(family.toLowerCase())) return ""
  return family
}

function resolvePrimaryBrandFontFamily(brand: HTMLElement): string {
  return primaryFontFamilyFromCss(getComputedStyle(brand).fontFamily)
    || brand.dataset.shareBrandFont?.trim()
    || ""
}

async function loadAndEmbedFonts(
  card: HTMLElement,
  getFontCSS: ShareImageFontEmbedder,
  signal: AbortSignal,
): Promise<string> {
  const brand = card.querySelector<HTMLElement>("[data-share-brand]")
  const primaryFontFamily = brand ? resolvePrimaryBrandFontFamily(brand) : ""
  if (!brand || !primaryFontFamily) throw new Error("Share-card brand font is missing")
  const loadedFaces = await document.fonts.load(
    `700 14px ${JSON.stringify(primaryFontFamily)}`,
    brand.textContent.trim(),
  )
  if (loadedFaces.length === 0) throw new Error("Brand font is unavailable")
  await document.fonts.ready
  throwIfAborted(signal)
  for (const element of [card, ...card.querySelectorAll<HTMLElement>("*")]) {
    element.style.fontFamily = getComputedStyle(element).fontFamily
  }
  const css = await getFontCSS(card)
  if (!css.trim()) throw new Error("Share-card fonts could not be embedded")
  return css
}

export async function prepareShareImageSession(
  source: HTMLElement,
  options: PrepareShareImageSessionOptions = {},
): Promise<PreparedShareImageSession> {
  const timeoutMs = options.timeoutMs ?? SHARE_IMAGE_ASSET_TIMEOUT_MS
  const waitForPaint = options.waitForPaint ?? nextPaint
  await withDeadline("source", timeoutMs, options.signal, (signal) => (
    waitForSource(source, signal, waitForPaint)
  ))
  throwIfAborted(options.signal)

  const loadedImages = loadedImageSources(source)
  const { host, card } = mountDetached(source)
  try {
    const maxSessionAssetBytes = options.maxSessionAssetBytes ?? SHARE_IMAGE_MAX_SESSION_ASSET_BYTES
    if (!Number.isSafeInteger(maxSessionAssetBytes) || maxSessionAssetBytes <= 0) {
      throw new ShareImageSessionError("assets", false, new Error("Session asset limit is invalid"))
    }
    const images = [...card.querySelectorAll<HTMLImageElement>("img")]
    const assetCache = new Map<string, Promise<string>>()
    const budget: ShareImageAssetBudget = {
      maxBytes: maxSessionAssetBytes,
      usedBytes: 0,
      decodedPixels: 0,
      staticBytes: 0,
    }
    let staticizeTail = Promise.resolve()
    const enqueueStaticize: ShareImageStaticizeQueue = <T>(run: () => Promise<T>) => {
      const result = staticizeTail.then(run, run)
      staticizeTail = result.then(() => undefined, () => undefined)
      return result
    }
    await withDeadline("assets", timeoutMs, options.signal, async (signal) => {
      await waitForPaint()
      throwIfAborted(signal)
    })
    const assetTargets = new Map<string, ShareImageAssetTarget>()
    for (const image of images) {
      try {
        const url = imageSource(image)
        if (url) mergeAssetTarget(assetTargets, new URL(url, window.location.href).href, assetTarget(image))
      } catch {
        continue
      }
    }
    const assetController = new AbortController()
    const abortAssets = () => assetController.abort()
    options.signal?.addEventListener("abort", abortAssets, { once: true })
    let resolved: Array<string | null>
    try {
      throwIfAborted(options.signal)
      resolved = await Promise.all(images.map((image) => resolveImage(
        image,
        options.fetchAsset ?? fetch,
        assetController.signal,
        timeoutMs,
        assetCache,
        assetTargets,
        budget,
        options.staticizeAsset ?? staticizeImageBlob,
        enqueueStaticize,
        loadedImages,
      )))
    } finally {
      options.signal?.removeEventListener("abort", abortAssets)
      abortAssets()
    }
    const resolvedAssets = new Map<string, string | null>()
    for (let index = 0; index < images.length; index += 1) {
      const image = images[index]!
      const rawSource = imageSource(image)
      const kind = imageKind(image)
      const dataUrl = resolved[index] ?? null
      if (rawSource) {
        resolvedAssets.set(`${kind}:${rawSource}`, dataUrl)
        try {
          const normalized = new URL(rawSource, window.location.href).href
          resolvedAssets.set(`${kind}:${normalized}`, dataUrl)
        } catch {
          // keep raw key only
        }
      }
      if (dataUrl) installImageBytes(image, dataUrl)
      else if (kind === "identity") replaceIdentityWithFallback(image)
      else replaceMarkdownImageWithFallback(image)
    }
    if ([...card.querySelectorAll<HTMLImageElement>("img")].some((image) => (
      !imageSource(image).startsWith("data:")
    ))) {
      throw new ShareImageSessionError("assets", false, new Error("Session contains a URL image"))
    }

    const fontEmbedCSS = await withDeadline("fonts", timeoutMs, options.signal, (signal) => (
      loadAndEmbedFonts(
        card,
        options.getFontCSS ?? ((node) => extractFontEmbedCSS(node, options.fetchAsset ?? fetch, signal)),
        signal,
      )
    ))
    const frozen = await withDeadline("freeze", timeoutMs, options.signal, async (signal) => {
      await waitForPaint()
      throwIfAborted(signal)
      card.removeAttribute("data-share-card-source")
      card.setAttribute("data-share-card", "")
      return freezeTree(card)
    })
    return Object.freeze({
      markup: card.outerHTML,
      assets: resolvedAssets,
      ...frozen,
      fontEmbedCSS,
    })
  } catch (error) {
    if (error instanceof ShareImageSessionError || (error as { name?: unknown })?.name === "AbortError") {
      throw error
    }
    throw new ShareImageSessionError("freeze", false, error)
  } finally {
    host.remove()
  }
}

export async function capturePreparedShareImage(
  source: HTMLElement,
  fontEmbedCSS: string,
  rasterize: ShareImageRasterizer,
  options: CaptureShareImageOptions = {},
): Promise<Blob> {
  const timeoutMs = options.timeoutMs ?? SHARE_IMAGE_RENDER_TIMEOUT_MS
  return withDeadline("rasterize", timeoutMs, options.signal, async (signal) => {
    await waitForPendingElements(source, signal)
    if ([...source.querySelectorAll<HTMLImageElement>("img")].some((image) => (
      !imageSource(image).startsWith("data:")
    ))) {
      throw new Error("Ready share session contains a URL image")
    }
    const { host, card } = mountDetached(source)
    const removeHost = () => host.remove()
    signal.addEventListener("abort", removeHost, { once: true })
    try {
      card.dataset.shareCaptureTree = "true"
      const frozen = freezeTree(card)
      throwIfAborted(signal)
      const isSticker = card.hasAttribute("data-share-sticker")
      const isWebKit = /AppleWebKit/.test(navigator.userAgent)
        && !/Chrome|Chromium|Android|Edg\/|OPR\//.test(navigator.userAgent)
      const backgroundColor = isSticker
        ? null
        : getComputedStyle(card).getPropertyValue("--card").trim() || null
      const scales = options.scales && options.scales.length > 0
        ? options.scales
        : options.maxBytes !== undefined
          ? SHARE_IMAGE_STEP_DOWN_SCALES
          : [SHARE_IMAGE_PIXEL_RATIO]
      const buildOptions = (scale: number): ModernScreenshotOptions => ({
        width: frozen.width,
        height: frozen.height,
        scale,
        backgroundColor,
        font: { cssText: fontEmbedCSS },
        fetch: { bypassingCache: false },
        timeout: timeoutMs,
        ...(isWebKit ? { features: { fixSvgXmlDecode: false } } : {}),
      })
      let warmed = false
      let lastBlob: Blob | null = null
      for (const scale of scales) {
        const rasterizeOptions = buildOptions(scale)
        if (isWebKit && !warmed) {
          const warmup = await rasterize(card, rasterizeOptions)
          throwIfAborted(signal)
          if (!warmup) throw new Error("Rasterizer returned no warmup image")
          warmed = true
        }
        const blob = await rasterize(card, rasterizeOptions)
        throwIfAborted(signal)
        if (!blob) throw new Error("Rasterizer returned no image")
        lastBlob = blob
        if (options.maxBytes === undefined || blob.size <= options.maxBytes) {
          return blob
        }
      }
      if (!lastBlob) throw new Error("Rasterizer returned no image")
      return lastBlob
    } finally {
      signal.removeEventListener("abort", removeHost)
      removeHost()
    }
  })
}
