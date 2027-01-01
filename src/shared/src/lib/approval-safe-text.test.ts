import { describe, expect, it } from "vitest"
import { formatApprovalSafeText } from "./approval-safe-text"

describe("formatApprovalSafeText", () => {
  it("returns the exact input reference with hasHiddenChars false on clean text", () => {
    const samples = [
      "",
      "Send Q2 launch checklist to alice@example.com",
      "Line 1\n\tIndented line 2\nLine 3",
      "\u4f60\u597d\u4e16\u754c \u3053\u3093\u306b\u3061\u306f \uc548\ub155\ud558\uc138\uc694",
      "Status: \u26a0\ufe0f \u2764\ufe0f \ud83d\ude80",
    ]
    for (const input of samples) {
      const result = formatApprovalSafeText(input)
      expect(result.hasHiddenChars).toBe(false)
      expect(result.text).toBe(input)
    }
  })

  it("normalizes benign CRLF silently while exposing standalone CR", () => {
    expect(formatApprovalSafeText("line1\r\nline2\r\n")).toEqual({
      text: "line1\nline2\n",
      hasHiddenChars: false,
    })
    expect(formatApprovalSafeText("safe\rfake")).toEqual({
      text: "safe[U+000D]fake",
      hasHiddenChars: true,
    })
    expect(formatApprovalSafeText("trailing\r")).toEqual({
      text: "trailing[U+000D]",
      hasHiddenChars: true,
    })
    expect(formatApprovalSafeText("a\r\nb\rc")).toEqual({
      text: "a\nb[U+000D]c",
      hasHiddenChars: true,
    })
  })

  it("exposes all Unicode Bidi override, isolate, and mark code points", () => {
    const bidiPoints = [
      0x061c,
      0x200e,
      0x200f,
      0x202a,
      0x202b,
      0x202c,
      0x202d,
      0x202e,
      0x2066,
      0x2067,
      0x2068,
      0x2069,
    ]
    for (const cp of bidiPoints) {
      const expectedToken = `[U+${cp.toString(16).toUpperCase().padStart(4, "0")}]`
      expect(formatApprovalSafeText(`a${String.fromCodePoint(cp)}b`)).toEqual({
        text: `a${expectedToken}b`,
        hasHiddenChars: true,
      })
    }
    expect(formatApprovalSafeText("invoice\u202efdp.exe")).toEqual({
      text: "invoice[U+202E]fdp.exe",
      hasHiddenChars: true,
    })
  })

  it("exposes zero-width, invisible format, line separator, and astral tag/VS-supplement chars", () => {
    const hiddenPoints = [
      0x00ad,
      0x034f,
      0x180e,
      0x200b,
      0x200c,
      0x2028,
      0x2029,
      0x2060,
      0x2061,
      0x2062,
      0x2063,
      0x2064,
      0xfeff,
      0xe0000,
      0xe0001,
      0xe0041,
      0xe007f,
      0xe0100,
      0xe01ef,
    ]
    for (const cp of hiddenPoints) {
      const expectedToken = `[U+${cp.toString(16).toUpperCase().padStart(4, "0")}]`
      expect(formatApprovalSafeText(`x${String.fromCodePoint(cp)}y`)).toEqual({
        text: `x${expectedToken}y`,
        hasHiddenChars: true,
      })
    }
    // Verify astral tags never split into two UTF-16 surrogate tokens
    const tagged = `hi${String.fromCodePoint(0xe0001, 0xe0041)}`
    const result = formatApprovalSafeText(tagged)
    expect(result).toEqual({
      text: "hi[U+E0001][U+E0041]",
      hasHiddenChars: true,
    })
  })

  it("exposes C0, DEL, C1, and 7-bit/8-bit ANSI escape sequences without swallowing text", () => {
    const c0Exposed = [0x00, 0x07, 0x08, 0x0b, 0x0c, 0x0e, 0x1b, 0x1f]
    for (const cp of c0Exposed) {
      const token = `[U+${cp.toString(16).toUpperCase().padStart(4, "0")}]`
      expect(formatApprovalSafeText(`a${String.fromCodePoint(cp)}b`)).toEqual({
        text: `a${token}b`,
        hasHiddenChars: true,
      })
    }
    for (const cp of [0x7f, 0x80, 0x85, 0x9b, 0x9d, 0x9f]) {
      const token = `[U+${cp.toString(16).toUpperCase().padStart(4, "0")}]`
      expect(formatApprovalSafeText(`a${String.fromCodePoint(cp)}b`)).toEqual({
        text: `a${token}b`,
        hasHiddenChars: true,
      })
    }
    expect(formatApprovalSafeText("\x1b[31mFAKE\x1b[0m")).toEqual({
      text: "[U+001B][31mFAKE[U+001B][0m",
      hasHiddenChars: true,
    })
    expect(formatApprovalSafeText("\x1b]0;spoof\x07ok")).toEqual({
      text: "[U+001B]]0;spoof[U+0007]ok",
      hasHiddenChars: true,
    })
    expect(formatApprovalSafeText("\u009b31mCSI")).toEqual({
      text: "[U+009B]31mCSI",
      hasHiddenChars: true,
    })
  })

  it("preserves valid RGI emoji ZWJ sequences while flagging adversarial ZWJ uses", () => {
    const validEmojiSequences = [
      "\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67\u200d\ud83d\udc66",
      "\ud83d\udc69\u200d\ud83d\udcbb",
      "\ud83c\udff3\ufe0f\u200d\ud83c\udf08",
      "\u2764\ufe0f\u200d\ud83d\udd25",
      "\ud83d\udc69\ud83c\udffd\u200d\ud83d\ude80",
      "\ud83d\udc08\u200d\u2b1b",
      "\ud83d\udc3b\u200d\u2744\ufe0f",
      "\ud83e\uddd1\u200d\u2696\ufe0f",
    ]
    for (const seq of validEmojiSequences) {
      expect(formatApprovalSafeText(`Ship ${seq} now`)).toEqual({
        text: `Ship ${seq} now`,
        hasHiddenChars: false,
      })
    }

    const adversarialZwj: Array<[string, string]> = [
      ["pay\u200dpal.com", "pay[U+200D]pal.com"],
      ["\ud83d\udc69\u200dadmin", "\ud83d\udc69[U+200D]admin"],
      ["admin\u200d\ud83d\udc69", "admin[U+200D]\ud83d\udc69"],
      ["\u200d", "[U+200D]"],
      ["\ud83d\udc69\u200d", "\ud83d\udc69[U+200D]"],
      ["\ud83d\udc69\u200d\u200d\ud83d\udcbb", "\ud83d\udc69[U+200D][U+200D]\ud83d\udcbb"],
      ["\ud83d\udc69\ufe0f\ufe0f\u200d\ud83d\udcbb", "\ud83d\udc69\ufe0f\ufe0f[U+200D]\ud83d\udcbb"],
    ]
    for (const [input, expected] of adversarialZwj) {
      expect(formatApprovalSafeText(input)).toEqual({
        text: expected,
        hasHiddenChars: true,
      })
    }
  })

  it("handles lone UTF-16 surrogates safely and scales linearly on large adversarial input", () => {
    expect(formatApprovalSafeText("bad\ud800end")).toEqual({
      text: "bad[U+D800]end",
      hasHiddenChars: true,
    })
    expect(formatApprovalSafeText("bad\udfffend")).toEqual({
      text: "bad[U+DFFF]end",
      hasHiddenChars: true,
    })
    expect(formatApprovalSafeText("\ud800\u200d\ud83d\udcbb")).toEqual({
      text: "[U+D800][U+200D]\ud83d\udcbb",
      hasHiddenChars: true,
    })

    const large = `${"a".repeat(50_000)}\u202e${"\u200d".repeat(50_000)}`
    const start = performance.now()
    const res = formatApprovalSafeText(large)
    const elapsedMs = performance.now() - start
    expect(res.hasHiddenChars).toBe(true)
    expect(res.text.startsWith(`${"a".repeat(50_000)}[U+202E][U+200D]`)).toBe(true)
    expect(elapsedMs).toBeLessThan(1_000)
  })
})
