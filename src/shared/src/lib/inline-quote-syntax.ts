import { codes } from "micromark-util-symbol"
import type { Construct, Effects, Extension, State, TokenizeContext } from "micromark-util-types"
import type {
  CompileContext,
  Extension as FromMarkdownExtension,
  Handle as FromMarkdownHandle,
} from "mdast-util-from-markdown"

declare module "micromark-util-types" {
  interface TokenTypeMap {
    inlineQuote: "inlineQuote"
  }
}

declare module "mdast" {
  interface RootContentMap {
    inlineQuote: InlineQuoteNode
  }
  interface PhrasingContentMap {
    inlineQuote: InlineQuoteNode
  }
}

/**
 * mdast leaf node produced by inline single-line quote syntax:
 *   `[[> "quoted text"]]`
 *   `[[> /Server#1234/channel#42 "quoted text"]]`
 *   `[[> /Server#1234/channel/#10#4 "quoted text"]]`
 *   `[[> /.group/ab12cd34#12 "quoted text"]]`
 *   `[[> #42 "quoted text"]]`
 */
export interface InlineQuoteNode {
  type: "inlineQuote"
  /** Unescaped single-line quoted text. */
  value: string
  /** Optional validated canonical message ref (`/<server#disc>/<channel>#N`, `/<server#disc>/<channel>/#R#N`, `/.group/<id>#N`, or `#N`). */
  sourceRef?: string
  /** Exact raw canonical wire token as parsed from the source markdown. */
  raw: string
}

const MAX_INLINE_QUOTE_REF_CHARS = 256
const INLINE_QUOTE_DM_REF_RE = /^#[1-9]\d*$/
const INLINE_QUOTE_REF_TERM =
  ".,;:!?)\\]}\"'\\u2014\\u2019\\u201D\\u2026\\u3001\\u3002\\u3009\\u300B\\u300D\\u300F\\u3011\\u3015\\u3017\\u3019\\u301B\\uFF01\\uFF02\\uFF07\\uFF09\\uFF0C\\uFF0E\\uFF1A\\uFF1B\\uFF1F\\uFF3D\\uFF5D"
const INLINE_QUOTE_REF_SEG = `[^\\s/#${INLINE_QUOTE_REF_TERM}]+`
const INLINE_QUOTE_CHANNEL_REF_RE = new RegExp(
  `^(?:/${INLINE_QUOTE_REF_SEG}#\\d{4,}/${INLINE_QUOTE_REF_SEG}|/\\.group/[0-9a-z]{8})(?:#[1-9]\\d*|/#[1-9]\\d*#[1-9]\\d*)$`,
  "u",
)

export function isValidInlineQuoteSourceRef(value: string): boolean {
  return INLINE_QUOTE_DM_REF_RE.test(value) || INLINE_QUOTE_CHANNEL_REF_RE.test(value)
}

export function escapeInlineQuoteText(value: string): string {
  return value.replace(/[\\"]/g, "\\$&")
}

export function unescapeInlineQuoteText(value: string): string {
  return value.replace(/\\(["\\])/g, "$1")
}

export function formatInlineQuote(
  quotedText: string,
  sourceRef?: string | null,
): string {
  const normalized = quotedText.replace(/\r\n?/g, "\n").trim()
  if (!normalized || normalized.includes("\n")) return ""
  const escaped = escapeInlineQuoteText(normalized)
  const trimmedRef = typeof sourceRef === "string" ? sourceRef.trim() : ""
  if (trimmedRef && isValidInlineQuoteSourceRef(trimmedRef)) {
    return `[[> ${trimmedRef} "${escaped}"]]`
  }
  return `[[> "${escaped}"]]`
}

function parseSerializedInlineQuote(raw: string): {
  value: string
  sourceRef?: string
} {
  // Raw is guaranteed by tokenizeInlineQuote to match:
  //   [[> "<escaped>"]]  OR  [[> <sourceRef> "<escaped>"]]
  const inner = raw.slice(4, -3) // strip `[[> ` and `"]]`
  if (inner.startsWith('"')) {
    return { value: unescapeInlineQuoteText(inner.slice(1)) }
  }
  const spaceQuoteIndex = inner.indexOf(' "')
  if (spaceQuoteIndex === -1) {
    return { value: unescapeInlineQuoteText(inner) }
  }
  const sourceRef = inner.slice(0, spaceQuoteIndex)
  const escapedText = inner.slice(spaceQuoteIndex + 2)
  return {
    sourceRef,
    value: unescapeInlineQuoteText(escapedText),
  }
}

function isLineEndingOrEof(code: Parameters<State>[0]): boolean {
  return (
    code === codes.eof ||
    code === codes.lineFeed ||
    code === codes.carriageReturn ||
    code === codes.carriageReturnLineFeed
  )
}

function codeToChar(code: number): string {
  return code <= 0xffff ? String.fromCharCode(code) : String.fromCodePoint(code)
}

function isHorizontalWhitespaceCode(code: Parameters<State>[0]): boolean {
  if (code === null || code < 0) return false
  if (code === codes.space || code === codes.horizontalTab || code === codes.virtualSpace) {
    return true
  }
  return /\s/.test(codeToChar(code))
}

export function inlineQuoteSyntax(): Extension {
  const construct: Construct = {
    name: "inlineQuote",
    tokenize: tokenizeInlineQuote,
  }
  return { text: { [codes.leftSquareBracket]: construct } }
}

function tokenizeInlineQuote(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  let refValue = ""
  let hasNonWhitespace = false

  return start

  function start(code: Parameters<State>[0]): State | undefined {
    if (code !== codes.leftSquareBracket) return nok(code)
    effects.enter("inlineQuote")
    effects.consume(code)
    return openBracket2
  }

  function openBracket2(code: Parameters<State>[0]): State | undefined {
    if (code !== codes.leftSquareBracket) return nok(code)
    effects.consume(code)
    return openChevron
  }

  function openChevron(code: Parameters<State>[0]): State | undefined {
    if (code !== codes.greaterThan) return nok(code)
    effects.consume(code)
    return afterChevronSpace
  }

  function afterChevronSpace(code: Parameters<State>[0]): State | undefined {
    if (code !== codes.space) return nok(code)
    effects.consume(code)
    return afterPrefix
  }

  function afterPrefix(code: Parameters<State>[0]): State | undefined {
    if (code === codes.quotationMark) {
      effects.consume(code)
      return bodyStart
    }
    if (code === codes.slash || code === codes.numberSign) {
      refValue = codeToChar(code)
      effects.consume(code)
      return refChar
    }
    return nok(code)
  }

  function refChar(code: Parameters<State>[0]): State | undefined {
    if (code === null || isLineEndingOrEof(code) || code === codes.quotationMark) {
      return nok(code)
    }
    if (code === codes.space) {
      if (!isValidInlineQuoteSourceRef(refValue)) {
        return nok(code)
      }
      effects.consume(code)
      return beforeBodyQuote
    }
    if (refValue.length >= MAX_INLINE_QUOTE_REF_CHARS || code < 0) {
      return nok(code)
    }
    refValue += codeToChar(code)
    effects.consume(code)
    return refChar
  }

  function beforeBodyQuote(code: Parameters<State>[0]): State | undefined {
    if (code !== codes.quotationMark) return nok(code)
    effects.consume(code)
    return bodyStart
  }

  function bodyStart(code: Parameters<State>[0]): State | undefined {
    if (isLineEndingOrEof(code) || code === codes.quotationMark) {
      return nok(code)
    }
    return bodyChar(code)
  }

  function bodyChar(code: Parameters<State>[0]): State | undefined {
    if (isLineEndingOrEof(code)) {
      return nok(code)
    }
    if (code === codes.backslash) {
      effects.consume(code)
      return bodyEscape
    }
    if (code === codes.quotationMark) {
      if (!hasNonWhitespace) return nok(code)
      effects.consume(code)
      return closeBracket1
    }
    if (!isHorizontalWhitespaceCode(code)) {
      hasNonWhitespace = true
    }
    effects.consume(code)
    return bodyChar
  }

  function bodyEscape(code: Parameters<State>[0]): State | undefined {
    if (isLineEndingOrEof(code)) {
      return nok(code)
    }
    hasNonWhitespace = true
    effects.consume(code)
    return bodyChar
  }

  function closeBracket1(code: Parameters<State>[0]): State | undefined {
    if (code !== codes.rightSquareBracket) return nok(code)
    effects.consume(code)
    return closeBracket2
  }

  function closeBracket2(code: Parameters<State>[0]): State | undefined {
    if (code !== codes.rightSquareBracket) return nok(code)
    effects.consume(code)
    effects.exit("inlineQuote")
    return ok
  }
}

export function inlineQuoteFromMarkdown(): FromMarkdownExtension {
  return {
    enter: { inlineQuote: enterInlineQuote },
    exit: { inlineQuote: exitInlineQuote },
  }
}

const enterInlineQuote: FromMarkdownHandle = function (this: CompileContext, token) {
  const raw = this.sliceSerialize(token)
  const parsed = parseSerializedInlineQuote(raw)
  this.enter(
    {
      type: "inlineQuote",
      value: parsed.value,
      ...(parsed.sourceRef ? { sourceRef: parsed.sourceRef } : {}),
      raw,
    },
    token,
  )
}

const exitInlineQuote: FromMarkdownHandle = function (this: CompileContext, token) {
  this.exit(token)
}
