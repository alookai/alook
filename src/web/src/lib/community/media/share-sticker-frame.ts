const STICKER_WOBBLE = [-0.55, 0.4, -0.2, 0.6, -0.45, 0.3, -0.5, 0.35] as const

export type StickerFrameGeometry = Readonly<{
  width: number
  height: number
  outerPath: string
  innerPath: string
  gradId: string
  rimFill: string
  rimStroke: string
  faceFill: string
  shadowFill: string
  shadowHalo: string
  sheenEdge: string
  sheenPeak: string
  sheenMid: string
}>

export function buildDieCutStickerPath(
  x0: number,
  y0: number,
  w: number,
  h: number,
  r: number,
  nHoriz: number,
  nVert: number,
  amplitude: number,
): string {
  const safeR = Math.max(4, Math.min(r, w / 3, h / 3))
  const f = (n: number) => Math.round(n * 100) / 100
  const parts: string[] = [`M ${f(x0 + safeR)} ${f(y0)}`]
  for (let i = 1; i < nHoriz; i += 1) {
    const x = x0 + safeR + ((w - 2 * safeR) * i) / nHoriz
    const dy = STICKER_WOBBLE[(i - 1) % STICKER_WOBBLE.length]! * amplitude
    parts.push(`L ${f(x)} ${f(y0 + dy)}`)
  }
  parts.push(`L ${f(x0 + w - safeR)} ${f(y0)}`)
  parts.push(`Q ${f(x0 + w - 0.4)} ${f(y0 + 0.4)} ${f(x0 + w)} ${f(y0 + safeR)}`)
  for (let i = 1; i < nVert; i += 1) {
    const y = y0 + safeR + ((h - 2 * safeR) * i) / nVert
    const dx = STICKER_WOBBLE[(i + 2) % STICKER_WOBBLE.length]! * amplitude
    parts.push(`L ${f(x0 + w + dx)} ${f(y)}`)
  }
  parts.push(`L ${f(x0 + w)} ${f(y0 + h - safeR)}`)
  parts.push(`Q ${f(x0 + w - 0.4)} ${f(y0 + h - 0.4)} ${f(x0 + w - safeR)} ${f(y0 + h)}`)
  for (let i = nHoriz - 1; i >= 1; i -= 1) {
    const x = x0 + safeR + ((w - 2 * safeR) * i) / nHoriz
    const dy = STICKER_WOBBLE[(i + 4) % STICKER_WOBBLE.length]! * amplitude
    parts.push(`L ${f(x)} ${f(y0 + h + dy)}`)
  }
  parts.push(`L ${f(x0 + safeR)} ${f(y0 + h)}`)
  parts.push(`Q ${f(x0 + 0.4)} ${f(y0 + h - 0.4)} ${f(x0)} ${f(y0 + h - safeR)}`)
  for (let i = nVert - 1; i >= 1; i -= 1) {
    const y = y0 + safeR + ((h - 2 * safeR) * i) / nVert
    const dx = STICKER_WOBBLE[(i + 5) % STICKER_WOBBLE.length]! * amplitude
    parts.push(`L ${f(x0 + dx)} ${f(y)}`)
  }
  parts.push(`L ${f(x0)} ${f(y0 + safeR)}`)
  parts.push(`Q ${f(x0 + 0.4)} ${f(y0 + 0.4)} ${f(x0 + safeR)} ${f(y0)} Z`)
  return parts.join(" ")
}

export function isDarkShareTheme(root: HTMLElement): boolean {
  const doc = root.ownerDocument.documentElement
  if (
    doc.classList.contains("dark") ||
    doc.getAttribute("data-color-mode") === "dark" ||
    doc.getAttribute("data-tn-mode") === "dark"
  ) {
    return true
  }
  return root.closest('[data-color-mode="dark"], [data-tn-mode="dark"], .dark') !== null
}

export function computeStickerFrameGeometry(
  width: number,
  height: number,
  dark: boolean,
): StickerFrameGeometry {
  const w = Math.max(80, Math.round(width * 10) / 10)
  const h = Math.max(60, Math.round(height * 10) / 10)
  const nHoriz = Math.max(3, Math.round((w - 48) / 52))
  const nVert = Math.max(2, Math.round((h - 48) / 52))
  return {
    width: w,
    height: h,
    outerPath: buildDieCutStickerPath(3.5, 3, w - 7, h - 7.5, 21, nHoriz, nVert, 1),
    innerPath: buildDieCutStickerPath(10, 9.5, w - 20, h - 20.5, 15, nHoriz, nVert, 1),
    gradId: `alook-share-sheen-${dark ? "d" : "l"}`,
    rimFill: dark ? "#2c2f38" : "#fffdf8",
    rimStroke: dark ? "rgba(255, 255, 255, 0.13)" : "rgba(40, 30, 15, 0.14)",
    faceFill: dark ? "#121317" : "#f6efe2",
    shadowFill: dark ? "rgba(0, 0, 0, 0.46)" : "rgba(40, 30, 15, 0.16)",
    shadowHalo: dark ? "rgba(0, 0, 0, 0.22)" : "rgba(40, 30, 15, 0.06)",
    sheenEdge: "rgba(255, 255, 255, 0)",
    sheenPeak: dark ? "rgba(255, 255, 255, 0.055)" : "rgba(255, 255, 255, 0.44)",
    sheenMid: dark ? "rgba(255, 255, 255, 0.015)" : "rgba(255, 255, 255, 0.1)",
  }
}

export function syncShareStickerFrame(root: HTMLElement, width: number, height: number): void {
  root.querySelector("[data-share-sticker-frame]")?.remove()
  const geometry = computeStickerFrameGeometry(width, height, isDarkShareTheme(root))
  const ns = "http://www.w3.org/2000/svg"
  const svg = root.ownerDocument.createElementNS(ns, "svg")
  svg.setAttribute("data-share-sticker-frame", "")
  svg.setAttribute("aria-hidden", "true")
  svg.setAttribute("width", String(geometry.width))
  svg.setAttribute("height", String(geometry.height))
  svg.setAttribute("viewBox", `0 0 ${geometry.width} ${geometry.height}`)
  svg.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:0;overflow:visible"
  svg.innerHTML = [
    `<defs><linearGradient id="${geometry.gradId}" x1="0%" y1="0%" x2="100%" y2="62%">`,
    `<stop offset="26%" stop-color="rgba(255, 255, 255, 0)"/>`,
    `<stop offset="39%" stop-color="${geometry.sheenPeak}"/>`,
    `<stop offset="50%" stop-color="${geometry.sheenMid}"/>`,
    `<stop offset="60%" stop-color="rgba(255, 255, 255, 0)"/>`,
    `</linearGradient></defs>`,
    `<path d="${geometry.outerPath}" transform="translate(0 1.75)" fill="${geometry.shadowFill}" stroke="${geometry.shadowHalo}" stroke-width="2.5" stroke-linejoin="round"/>`,
    `<path d="${geometry.outerPath}" fill="${geometry.rimFill}" stroke="${geometry.rimStroke}" stroke-width="0.8" stroke-linejoin="round"/>`,
    `<path d="${geometry.innerPath}" fill="${geometry.faceFill}"/>`,
    `<path d="${geometry.innerPath}" fill="url(#${geometry.gradId})"/>`,
  ].join("")
  root.insertBefore(svg, root.firstChild)
}
