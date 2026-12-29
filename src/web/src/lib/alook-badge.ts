export const BADGE_PATH_PREFIX = "/badge"
export const DEFAULT_BADGE_LEFT_LABEL = "Alook"
export const DEFAULT_BADGE_RIGHT_LABEL = "Join us"
export const DEFAULT_INVITE_BADGE_RIGHT_LABEL = "Join"
export const MAX_BADGE_LABEL_CODE_POINTS = 64

export const BADGE_LEFT_BG = "#1F1B18"
export const BADGE_RIGHT_BG = "#E87D0D"

const BADGE_HEIGHT = 20
const ICON_X = 5
const ICON_Y = 3
const ICON_SIZE = 14
const ICON_GAP = 4
const SIDE_PAD = 6

// 32x32 single-head Alook mascot PNG extracted from src/web/src/app/favicon.ico (guarded in tests).
export const ALOOK_FAVICON_32_PNG_BASE64 = [
  "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAC9ElEQVR4Ae3AA6AkWZbG8f937o3IzKdyS2Oubdu2bdu2bdu2",
  "bWmMnpZKr54yMyLu+Xa3anqmhztr1a/y34vKv4O/68HHmZavRfqluZ/it6Fd0gee/Wv+ZYh/A3/Xg48zHH4W8NG8YH+N4rvp",
  "Ft+j97l1l+cP8a/kb7vutcn8LvCDeZHoViLeRx9wz2/zvBD/An/XdQ9maK8FvDTw2sBL828SH6MPuvereU6IF8Dfdt1rk+2r",
  "gJfmP4p4H33g2e/m2RDPxd/14OMMR98Ffmv+U+ht9EH3/TRXIB7A3/Xg4wyHvwW8NP9pdCv9xsvofW7dBQgeaDz8KeCl+U/l",
  "BzMefjZXEDyTv/XMe2Nem/8K5r24guB+1mfxLzn14vDmPwVv+N1w6sV5Hq/yefDmPwUv9wn8C477W8+8N0AA+FvPvDf4wfxL",
  "3vyn4IZX42t+5snsvvTn8xxe4oPgJT6I337SyE/f/gi4/tV44fTWAAGA9dq8KGbH+O3f/m0++qM/mq/+jh/nOfQ7AHz2Z382",
  "b/M2bwPbN/NC2a8FIAB/y5mLwHH+JY98Z3jtr+Wrv+KLee+H/C3Hz/06z9Ifg7f4aX77786y+7Q/5q2nr+Rf1JeHCMDfcsb8",
  "d4jyOuFvPfPS/Dvdej55n+/ZRx90llvPJ/8KVFSO48a/xnt/9z7PuJAA3Hq+ceu5xrFF8FlvvsmDTwX/ClT+Dd76pWf89pNG",
  "/vr2ifd65TkPPl1465fqOb4h/pWo/Bu89Uv3vPVL9/wHoPLfi8p/LyqZr81/H4KI3+a/D5X/RvqAe3479AH3/DboGfyX0zMA",
  "AgD01fzX+26AANAH3fvVoO/hv4z+hn7jqwGCZ9IH3ffeEB/Dfzr9DX28td7n1l0A8Vz8Xdc9mCHfG/zRwDH+41wCfTX9xlfr",
  "fW7d5QrEC+Fvu+61cXtrzEuDHgx+EP8qegbw28i/Tbf503qfW3d5Toh/JX/bda/N/dwejPVgAORbUbmVZ9IH3PPb/MsQ/734",
  "R5Ji0ZCzMywFAAAAAElFTkSuQmCC",
].join("")

const ALOOK_BADGE_ICON_IMAGE =
  `<image x="${ICON_X}" y="${ICON_Y}" width="${ICON_SIZE}" height="${ICON_SIZE}" `
  + `href="data:image/png;base64,${ALOOK_FAVICON_32_PNG_BASE64}"/>`

// Verdana 11px proportional glyph widths (px); fallback 6.8px for other non-wide code points.
const VERDANA_11_WIDTHS: Readonly<Record<string, number>> = {
  " ": 3.9, "!": 4.3, '"': 5.0, "#": 9.0, "$": 7.0, "%": 11.8, "&": 8.0, "'": 3.0,
  "(": 5.0, ")": 5.0, "*": 7.0, "+": 9.0, ",": 4.0, "-": 5.0, ".": 4.0, "/": 5.0,
  "0": 7.0, "1": 7.0, "2": 7.0, "3": 7.0, "4": 7.0, "5": 7.0, "6": 7.0, "7": 7.0,
  "8": 7.0, "9": 7.0, ":": 5.0, ";": 5.0, "<": 9.0, "=": 9.0, ">": 9.0, "?": 6.0,
  "@": 11.0, A: 7.5, B: 7.5, C: 7.7, D: 8.5, E: 7.0, F: 6.3, G: 8.5, H: 8.3,
  I: 4.6, J: 5.0, K: 7.6, L: 6.1, M: 9.3, N: 8.2, O: 8.7, P: 6.6, Q: 8.7, R: 7.7,
  S: 7.5, T: 6.8, U: 8.1, V: 7.5, W: 10.9, X: 7.5, Y: 6.8, Z: 7.5, "[": 5.0,
  "\\": 5.0, "]": 5.0, "^": 9.0, _: 7.0, "`": 7.0, a: 6.6, b: 6.9, c: 5.7, d: 6.9,
  e: 6.6, f: 3.9, g: 6.9, h: 7.0, i: 3.0, j: 3.8, k: 6.5, l: 3.0, m: 10.7, n: 7.0,
  o: 6.7, p: 6.9, q: 6.9, r: 4.7, s: 5.7, t: 4.3, u: 7.0, v: 6.5, w: 9.0, x: 6.5,
  y: 6.5, z: 5.8, "{": 7.0, "|": 5.0, "}": 7.0, "~": 9.0,
}

function isZeroWidthCodePoint(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f)
    || (cp >= 0x200b && cp <= 0x200d)
    || (cp >= 0xfe00 && cp <= 0xfe0f)
    || (cp >= 0x1f3fb && cp <= 0x1f3ff)
  )
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f)
    || (cp >= 0x2600 && cp <= 0x27bf)
    || (cp >= 0x2e80 && cp <= 0xa4cf)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe10 && cp <= 0xfe6f)
    || (cp >= 0xff01 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6)
    || (cp >= 0x1f000 && cp <= 0x1faff)
    || (cp >= 0x20000 && cp <= 0x3ffff)
  )
}

export function measureBadgeTextWidth(text: string): number {
  let width = 0
  for (const ch of text) {
    const ascii = VERDANA_11_WIDTHS[ch]
    if (ascii !== undefined) {
      width += ascii
      continue
    }
    const cp = ch.codePointAt(0)!
    if (isZeroWidthCodePoint(cp)) continue
    width += isWideCodePoint(cp) ? 11.2 : 6.8
  }
  return Math.max(1, Math.ceil(width))
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
}

export function sanitizeBadgeLabel(raw: string): string | null {
  let cleaned = ""
  for (const ch of raw) {
    const cp = ch.codePointAt(0)!
    if (
      cp <= 0x1f
      || (cp >= 0x7f && cp <= 0x9f)
      || (cp >= 0xd800 && cp <= 0xdfff)
      || cp === 0xfffe
      || cp === 0xffff
    ) {
      continue
    }
    cleaned += ch
  }
  const trimmed = cleaned.trim()
  if (!trimmed) return null
  let count = 0
  for (let i = 0; i < trimmed.length;) {
    count += 1
    if (count > MAX_BADGE_LABEL_CODE_POINTS) return null
    i += trimmed.codePointAt(i)! > 0xffff ? 2 : 1
  }
  return trimmed
}

export function resolveDefaultBadgeLeftLabel(serverName?: string): string {
  if (!serverName) return DEFAULT_BADGE_LEFT_LABEL
  const cleaned = sanitizeBadgeLabel(serverName)
  if (cleaned) return cleaned
  const truncated = Array.from(serverName.trim()).slice(0, MAX_BADGE_LABEL_CODE_POINTS).join("")
  return sanitizeBadgeLabel(truncated) ?? DEFAULT_BADGE_LEFT_LABEL
}

export interface AlookBadgeLabels {
  left?: string
  right?: string
}

export function resolveBadgeLabels(
  labels: AlookBadgeLabels = {},
  defaults: { left?: string; right?: string } = {},
): { left: string; right: string } {
  const fallbackLeft = sanitizeBadgeLabel(defaults.left ?? "") ?? DEFAULT_BADGE_LEFT_LABEL
  const fallbackRight = sanitizeBadgeLabel(defaults.right ?? "") ?? DEFAULT_BADGE_RIGHT_LABEL
  return {
    left: sanitizeBadgeLabel(labels.left ?? "") ?? fallbackLeft,
    right: sanitizeBadgeLabel(labels.right ?? "") ?? fallbackRight,
  }
}

export function renderAlookBadgeSvg(left: string, right: string): string {
  const leftTextWidth = measureBadgeTextWidth(left)
  const rightTextWidth = measureBadgeTextWidth(right)
  const leftTextStart = ICON_X + ICON_SIZE + ICON_GAP
  const leftWidth = leftTextStart + leftTextWidth + SIDE_PAD
  const rightWidth = SIDE_PAD + rightTextWidth + SIDE_PAD
  const totalWidth = leftWidth + rightWidth
  const leftTextX = Math.round((leftTextStart + leftTextWidth / 2) * 10)
  const rightTextX = Math.round((leftWidth + rightWidth / 2) * 10)
  const leftTextLen = leftTextWidth * 10
  const rightTextLen = rightTextWidth * 10
  const escapedLeft = escapeXml(left)
  const escapedRight = escapeXml(right)
  const accessibleLabel = `${escapedLeft}: ${escapedRight}`
  const clipId = `alook-badge-clip-${totalWidth}`

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${BADGE_HEIGHT}" `,
    `viewBox="0 0 ${totalWidth} ${BADGE_HEIGHT}" role="img" aria-label="${accessibleLabel}">`,
    `<title>${accessibleLabel}</title>`,
    `<linearGradient id="alook-badge-gloss" x2="0" y2="100%">`,
    `<stop offset="0" stop-color="#bbb" stop-opacity=".1"/>`,
    `<stop offset="1" stop-color="#000" stop-opacity=".1"/>`,
    `</linearGradient>`,
    `<clipPath id="${clipId}">`,
    `<rect width="${totalWidth}" height="${BADGE_HEIGHT}" rx="3" fill="#fff"/>`,
    `</clipPath>`,
    `<g clip-path="url(#${clipId})">`,
    `<rect width="${leftWidth}" height="${BADGE_HEIGHT}" fill="${BADGE_LEFT_BG}"/>`,
    `<rect x="${leftWidth}" width="${rightWidth}" height="${BADGE_HEIGHT}" fill="${BADGE_RIGHT_BG}"/>`,
    `<rect width="${totalWidth}" height="${BADGE_HEIGHT}" fill="url(#alook-badge-gloss)"/>`,
    `</g>`,
    ALOOK_BADGE_ICON_IMAGE,
    `<g fill="#fff" text-anchor="middle" `,
    `font-family="Verdana,Geneva,DejaVu Sans,sans-serif" `,
    `text-rendering="geometricPrecision" font-size="110">`,
    `<text aria-hidden="true" x="${leftTextX}" y="150" fill="#010101" `,
    `fill-opacity=".3" transform="scale(.1)" textLength="${leftTextLen}">${escapedLeft}</text>`,
    `<text x="${leftTextX}" y="140" transform="scale(.1)" `,
    `textLength="${leftTextLen}">${escapedLeft}</text>`,
    `<text aria-hidden="true" x="${rightTextX}" y="150" fill="#010101" `,
    `fill-opacity=".3" transform="scale(.1)" textLength="${rightTextLen}">${escapedRight}</text>`,
    `<text x="${rightTextX}" y="140" transform="scale(.1)" `,
    `textLength="${rightTextLen}">${escapedRight}</text>`,
    `</g></svg>`,
  ].join("")
}

export function buildAlookBadgeDataUri(labels: AlookBadgeLabels = {}): string {
  const { left, right } = resolveBadgeLabels(labels)
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderAlookBadgeSvg(left, right))}`
}

function encodeBadgeComponent(segment: string): string {
  return encodeURIComponent(segment)
    .replaceAll("(", "%28")
    .replaceAll(")", "%29")
}

function needsBadgeQueryForm(label: string): boolean {
  return label === "." || label === ".." || label.includes("/") || label.includes("\\")
}

function sanitizeSafeInviteUrl(rawUrl: string): string {
  let cleaned = ""
  for (const ch of rawUrl) {
    const cp = ch.codePointAt(0)!
    if (cp <= 0x20 || (cp >= 0x7f && cp <= 0x9f) || ch.trim() === "") continue
    cleaned += ch
  }
  if ((cleaned.startsWith("/") && !cleaned.startsWith("//")) || /^https?:\/\//i.test(cleaned)) {
    return cleaned
  }
  throw new Error("Unsupported invite URL scheme")
}

export function buildAlookBadgeUrl(origin: string, labels: AlookBadgeLabels = {}): string {
  const base = origin.replace(/\/+$/, "")
  const { left, right } = resolveBadgeLabels(labels)
  if (needsBadgeQueryForm(left) || needsBadgeQueryForm(right)) {
    return (
      `${base}${BADGE_PATH_PREFIX}`
      + `?left=${encodeBadgeComponent(left)}&right=${encodeBadgeComponent(right)}`
    )
  }
  if (left === DEFAULT_BADGE_LEFT_LABEL && right === DEFAULT_BADGE_RIGHT_LABEL) {
    return `${base}${BADGE_PATH_PREFIX}`
  }
  if (left === DEFAULT_BADGE_LEFT_LABEL) {
    return `${base}${BADGE_PATH_PREFIX}/${encodeBadgeComponent(right)}`
  }
  return `${base}${BADGE_PATH_PREFIX}/${encodeBadgeComponent(left)}/${encodeBadgeComponent(right)}`
}

export function buildInviteBadgeMarkdown(
  inviteUrl: string,
  origin: string,
  labels: AlookBadgeLabels = {},
): string {
  const { left, right } = resolveBadgeLabels(labels)
  const badgeUrl = buildAlookBadgeUrl(origin, { left, right })
  const safeInviteUrl = sanitizeSafeInviteUrl(inviteUrl)
    .replaceAll("(", "%28")
    .replaceAll(")", "%29")
    .replaceAll("|", "%7C")
  const alt = `${left}: ${right}`
    .replaceAll("\\", "\\\\")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
    .replaceAll("|", "\\|")
  return `[![${alt}](${badgeUrl})](${safeInviteUrl})`
}

export function buildInviteBadgeHtml(
  inviteUrl: string,
  origin: string,
  labels: AlookBadgeLabels = {},
): string {
  const { left, right } = resolveBadgeLabels(labels)
  const badgeUrl = buildAlookBadgeUrl(origin, { left, right })
  const safeInviteUrl = sanitizeSafeInviteUrl(inviteUrl)
  const alt = escapeXml(`${left}: ${right}`)
  return `<a href="${escapeXml(safeInviteUrl)}"><img src="${escapeXml(badgeUrl)}" alt="${alt}" /></a>`
}
