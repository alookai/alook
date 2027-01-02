import {
  createContext,
  destroyContext,
  domToForeignObjectSvg,
  loadMedia,
  type Options as ModernScreenshotOptions,
} from "modern-screenshot"

export type ShareRasterizeOptionsInput = Readonly<{
  width: number
  height: number
  scale: number
  backgroundColor: string | null
  fontEmbedCSS: string
  timeoutMs: number
  isWebKit: boolean
}>

function isHtmlImageNode(node: Node): node is HTMLImageElement {
  return (
    node.nodeType === 1
    && (
      (typeof HTMLImageElement !== "undefined" && node instanceof HTMLImageElement)
      || (node as Element).tagName.toUpperCase() === "IMG"
    )
  )
}

export function setSyncShareImageDecoding(image: HTMLImageElement): void {
  image.decoding = "sync"
  image.setAttribute("decoding", "sync")
}

export function forceSyncShareImageNode(node: Node): void {
  if (!isHtmlImageNode(node)) return
  setSyncShareImageDecoding(node)
  node.loading = "eager"
  node.setAttribute("loading", "eager")
}

export function isWebKitShareBrowser(userAgent: string): boolean {
  return /AppleWebKit/.test(userAgent) && !/Chrome|Chromium|Android|Edg\/|OPR\//.test(userAgent)
}

export function createShareRasterizeOptions(input: ShareRasterizeOptionsInput): ModernScreenshotOptions {
  return {
    width: input.width,
    height: input.height,
    scale: input.scale,
    backgroundColor: input.backgroundColor,
    font: { cssText: input.fontEmbedCSS },
    fetch: { bypassingCache: false },
    timeout: input.timeoutMs,
    onCloneEachNode: forceSyncShareImageNode,
    ...(input.isWebKit ? { features: { fixSvgXmlDecode: false } } : {}),
  }
}

export type WebKitSingleSvgRasterOptions = Readonly<{
  width: number
  height: number
  scales: readonly number[]
  backgroundColor: string | null
  fontEmbedCSS: string
  timeoutMs: number
  maxBytes?: number
  signal: AbortSignal
}>

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Share image capture aborted", "AbortError")
  }
}

function serializeSvgDataUrl(svg: SVGElement): string {
  const xhtml = new XMLSerializer()
    .serializeToString(svg)
    .replace(/[\u0000-\u0008\v\f\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/gu, "")
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xhtml)}`
}

async function waitNextPaint(signal: AbortSignal): Promise<void> {
  throwIfAborted(signal)
  await new Promise<void>((resolve) => {
    const finish = () => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }
    const onAbort = () => finish()
    signal.addEventListener("abort", onAbort, { once: true })
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => finish())
    } else {
      setTimeout(finish, 0)
    }
  })
  throwIfAborted(signal)
}

function drawSvgToCanvas(
  doc: Document,
  image: HTMLImageElement,
  width: number,
  height: number,
  backgroundColor: string | null,
): HTMLCanvasElement {
  const canvas = doc.createElement("canvas")
  canvas.width = Math.max(1, Math.floor(width))
  canvas.height = Math.max(1, Math.floor(height))
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("Canvas 2D context unavailable")
  if (backgroundColor) {
    ctx.fillStyle = backgroundColor
    ctx.fillRect(0, 0, canvas.width, canvas.height)
  }
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
  return canvas
}

async function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob((result) => resolve(result), "image/png", 1)
  })
  if (!blob) throw new Error("Rasterizer returned no image")
  return blob
}

export async function rasterizeWebKitSingleSvg(
  card: HTMLElement,
  options: WebKitSingleSvgRasterOptions,
): Promise<Blob> {
  const { width, height, scales, backgroundColor, fontEmbedCSS, timeoutMs, maxBytes, signal } = options
  const firstScale = scales[0] ?? 2
  const contextOptions: ModernScreenshotOptions & { autoDestruct: false } = {
    ...createShareRasterizeOptions({
      width,
      height,
      scale: firstScale,
      backgroundColor,
      fontEmbedCSS,
      timeoutMs,
      isWebKit: true,
    }),
    autoDestruct: false,
  }
  const context = await createContext(card, contextOptions)
  let svg: SVGElement
  try {
    throwIfAborted(signal)
    svg = await domToForeignObjectSvg(context)
  } finally {
    destroyContext(context)
  }
  throwIfAborted(signal)

  const doc = card.ownerDocument
  const dataUrl = serializeSvgDataUrl(svg)
  const image = await loadMedia(dataUrl, { ownerDocument: doc, timeout: timeoutMs })
  throwIfAborted(signal)

  // Warm up SVGImage subresource/font/emoji decode at target scale (avoiding 1x bitmap
  // emoji caching in WebKit) without cloning the DOM twice or encoding a throwaway PNG.
  drawSvgToCanvas(doc, image, width * firstScale, height * firstScale, backgroundColor)
  if (typeof image.decode === "function") {
    await image.decode().catch(() => undefined)
  }
  await waitNextPaint(signal)

  let lastBlob: Blob | null = null
  for (const scale of scales) {
    throwIfAborted(signal)
    const canvas = drawSvgToCanvas(doc, image, width * scale, height * scale, backgroundColor)
    const blob = await canvasToPngBlob(canvas)
    throwIfAborted(signal)
    lastBlob = blob
    if (maxBytes === undefined || blob.size <= maxBytes) {
      return blob
    }
  }
  if (!lastBlob) throw new Error("Rasterizer returned no image")
  return lastBlob
}
