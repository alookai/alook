export interface ApprovalSafeTextResult {
  text: string
  hasHiddenChars: boolean
}

const EXTENDED_PICTOGRAPHIC_RE = /^\p{Extended_Pictographic}$/u

function isExtendedPictographic(cp: number): boolean {
  if (cp < 0x00a9 || (cp >= 0xd800 && cp <= 0xdfff)) return false
  return EXTENDED_PICTOGRAPHIC_RE.test(String.fromCodePoint(cp))
}

function isEmojiZwjLeftModifier(cp: number): boolean {
  return cp === 0xfe0f || (cp >= 0x1f3fb && cp <= 0x1f3ff)
}

function isValidEmojiZwj(
  text: string,
  index: number,
  prevCp: number,
  prevPrevCp: number,
): boolean {
  const hasValidLeft =
    isExtendedPictographic(prevCp) ||
    (isEmojiZwjLeftModifier(prevCp) && isExtendedPictographic(prevPrevCp))
  if (!hasValidLeft || index + 1 >= text.length) return false
  const nextCp = text.codePointAt(index + 1)!
  return isExtendedPictographic(nextCp)
}

function isHiddenCodePoint(cp: number): boolean {
  if (cp <= 0x1f) return cp !== 0x09 && cp !== 0x0a
  if (cp >= 0x7f && cp <= 0x9f) return true
  if (cp === 0x00ad || cp === 0x034f || cp === 0x061c || cp === 0x180e) return true
  if (cp === 0x200b || cp === 0x200c || cp === 0x200e || cp === 0x200f) return true
  if (cp >= 0x2028 && cp <= 0x202e) return true
  if ((cp >= 0x2060 && cp <= 0x2064) || (cp >= 0x2066 && cp <= 0x2069)) return true
  if (cp >= 0xd800 && cp <= 0xdfff) return true
  if (cp === 0xfeff) return true
  if (cp >= 0xe0000 && cp <= 0xe007f) return true
  if (cp >= 0xe0100 && cp <= 0xe01ef) return true
  return false
}

function formatCodePointToken(cp: number): string {
  return `[U+${cp.toString(16).toUpperCase().padStart(4, "0")}]`
}

/**
 * Reveals invisible Unicode Bidi, zero-width/format, tag, variation-selector-supplement,
 * and non-newline/non-tab control characters as visible `[U+XXXX]` tokens for security review.
 * Normalizes benign CRLF (`\r\n`) to `\n` silently and preserves valid RGI emoji ZWJ sequences.
 */
export function formatApprovalSafeText(text: string): ApprovalSafeTextResult {
  let out = ""
  let sliceStart = 0
  let dirty = false
  let hasHiddenChars = false
  let prevCp = -1
  let prevPrevCp = -1

  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!
    const step = cp > 0xffff ? 2 : 1

    if (cp === 0x0d && i + 1 < text.length && text.charCodeAt(i + 1) === 0x0a) {
      out += `${text.slice(sliceStart, i)}\n`
      dirty = true
      sliceStart = i + 2
      prevPrevCp = prevCp
      prevCp = 0x0a
      i += 2
      continue
    }

    if (cp === 0x200d) {
      if (!isValidEmojiZwj(text, i, prevCp, prevPrevCp)) {
        out += `${text.slice(sliceStart, i)}[U+200D]`
        dirty = true
        hasHiddenChars = true
        sliceStart = i + 1
      }
      prevPrevCp = prevCp
      prevCp = cp
      i += 1
      continue
    }

    if (isHiddenCodePoint(cp)) {
      out += text.slice(sliceStart, i) + formatCodePointToken(cp)
      dirty = true
      hasHiddenChars = true
      sliceStart = i + step
      prevPrevCp = prevCp
      prevCp = cp
      i += step
      continue
    }

    prevPrevCp = prevCp
    prevCp = cp
    i += step
  }

  if (!dirty) return { text, hasHiddenChars: false }
  return {
    text: out + text.slice(sliceStart),
    hasHiddenChars,
  }
}
