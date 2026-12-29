import { describe, it, expect } from "vitest"
import * as alook from ".."
import {
  ICON_CROP_MIN_ZOOM,
  ICON_CROP_MAX_ZOOM,
  ICON_CROP_OUTPUT_SIZE,
  MAX_ICON_SOURCE_FILE_SIZE_BYTES,
  MAX_SERVER_ICON_SIZE_BYTES,
  ALLOWED_ICON_SOURCE_MIME_TYPES,
  MAX_ATTACHMENT_THUMBNAIL_EDGE_PX,
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
  MAX_CHANNEL_NAME_LENGTH,
  MAX_THREAD_NAME_LENGTH,
  MESSAGE_PREVIEW_LENGTH,
  truncateChannelTitle,
  truncateMessagePreview,
} from "./community"

describe("Community attachment thumbnail constants", () => {
  it("locks the 720px and 256 KiB policy through both export surfaces", () => {
    expect(MAX_ATTACHMENT_THUMBNAIL_EDGE_PX).toBe(720)
    expect(MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES).toBe(256 * 1024)
    expect(alook.MAX_ATTACHMENT_THUMBNAIL_EDGE_PX).toBe(MAX_ATTACHMENT_THUMBNAIL_EDGE_PX)
    expect(alook.MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES).toBe(MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES)
  })
})

describe("icon-crop constants", () => {
  it("ICON_CROP_MIN_ZOOM is less than ICON_CROP_MAX_ZOOM", () => {
    expect(ICON_CROP_MIN_ZOOM).toBeLessThan(ICON_CROP_MAX_ZOOM)
  })

  it("ICON_CROP_OUTPUT_SIZE is 256 and MAX_SERVER_ICON_SIZE_BYTES is 1 MiB", () => {
    expect(ICON_CROP_OUTPUT_SIZE).toBe(256)
    expect(MAX_SERVER_ICON_SIZE_BYTES).toBe(1 * 1024 * 1024)
    expect(alook.MAX_SERVER_ICON_SIZE_BYTES).toBe(MAX_SERVER_ICON_SIZE_BYTES)
  })

  it("MAX_ICON_SOURCE_FILE_SIZE_BYTES is a positive number", () => {
    expect(MAX_ICON_SOURCE_FILE_SIZE_BYTES).toBeGreaterThan(0)
  })

  it("ALLOWED_ICON_SOURCE_MIME_TYPES excludes gif", () => {
    expect(ALLOWED_ICON_SOURCE_MIME_TYPES).toContain("image/png")
    expect(ALLOWED_ICON_SOURCE_MIME_TYPES).toContain("image/jpeg")
    expect(ALLOWED_ICON_SOURCE_MIME_TYPES).toContain("image/webp")
    expect(ALLOWED_ICON_SOURCE_MIME_TYPES).not.toContain("image/gif")
  })

  it("all four constants round-trip through the @alook/shared index re-export", () => {
    expect(alook.ICON_CROP_MIN_ZOOM).toBe(ICON_CROP_MIN_ZOOM)
    expect(alook.ICON_CROP_MAX_ZOOM).toBe(ICON_CROP_MAX_ZOOM)
    expect(alook.ICON_CROP_OUTPUT_SIZE).toBe(ICON_CROP_OUTPUT_SIZE)
    expect(alook.MAX_ICON_SOURCE_FILE_SIZE_BYTES).toBe(MAX_ICON_SOURCE_FILE_SIZE_BYTES)
    expect(alook.ALLOWED_ICON_SOURCE_MIME_TYPES).toEqual(ALLOWED_ICON_SOURCE_MIME_TYPES)
  })
})

describe("truncateMessagePreview", () => {
  it("keeps previews at or below the limit unchanged", () => {
    const exact = "x".repeat(MESSAGE_PREVIEW_LENGTH)
    expect(truncateMessagePreview(exact)).toBe(exact)
    expect(truncateMessagePreview("short")).toBe("short")
  })

  it("replaces the final code unit with an ellipsis only when the preview exceeds the limit", () => {
    const result = truncateMessagePreview("x".repeat(MESSAGE_PREVIEW_LENGTH + 1))
    expect(result).toBe(`${"x".repeat(MESSAGE_PREVIEW_LENGTH - 1)}…`)
    expect(result.length).toBe(MESSAGE_PREVIEW_LENGTH)
  })

  it("does not split a surrogate pair at the truncation boundary", () => {
    const result = truncateMessagePreview(`${"x".repeat(MESSAGE_PREVIEW_LENGTH - 2)}😀tail`)
    expect(result).toBe(`${"x".repeat(MESSAGE_PREVIEW_LENGTH - 2)}…`)
    expect(result.length).toBeLessThanOrEqual(MESSAGE_PREVIEW_LENGTH)
    const beforeEllipsis = result.charCodeAt(result.length - 2)
    expect(beforeEllipsis < 0xd800 || beforeEllipsis > 0xdbff).toBe(true)
  })

  it("round-trips through the @alook/shared index re-export", () => {
    expect(alook.truncateMessagePreview).toBe(truncateMessagePreview)
  })
})

describe("truncateChannelTitle and MAX_THREAD_NAME_LENGTH", () => {
  it("exports MAX_THREAD_NAME_LENGTH = 500 while keeping MAX_CHANNEL_NAME_LENGTH = 100", () => {
    expect(MAX_CHANNEL_NAME_LENGTH).toBe(100)
    expect(MAX_THREAD_NAME_LENGTH).toBe(500)
    expect(alook.MAX_THREAD_NAME_LENGTH).toBe(500)
    expect(alook.truncateChannelTitle).toBe(truncateChannelTitle)
  })

  it("keeps trimmed titles within maxChars unchanged and handles <= 1 bounds", () => {
    const exact = "a".repeat(100)
    expect(truncateChannelTitle(`  ${exact}  `, 100)).toBe(exact)
    expect(truncateChannelTitle("short", 100)).toBe("short")
    expect(truncateChannelTitle("anything", 0)).toBe("")
    expect(truncateChannelTitle("anything", 1)).toBe("…")
  })

  it("breaks cleanly on an ASCII word boundary in the last 25% without mid-word cuts", () => {
    const input = "Fix clones DM thread title BEFORE and AFTER screenshot comparison"
    const result = truncateChannelTitle(input, 30)
    expect(result).toBe("Fix clones DM thread title…")
    expect(result.length).toBeLessThanOrEqual(30)
  })

  it("breaks cleanly on newline and tab whitespace boundaries in the last 25%", () => {
    expect(truncateChannelTitle("Fix clones DM thread title\nBEFORE and AFTER", 30)).toBe(
      "Fix clones DM thread title…",
    )
    expect(truncateChannelTitle("Fix clones DM thread title\tBEFORE and AFTER", 30)).toBe(
      "Fix clones DM thread title…",
    )
    expect(truncateChannelTitle("Fix clones DM thread title\t\nBEFORE and AFTER", 31)).toBe(
      "Fix clones DM thread title…",
    )
  })

  it("keeps the complete final word when a space sits right at the truncation boundary", () => {
    const result = truncateChannelTitle("Fix clones DM a bad BEFORE", 20)
    expect(result).toBe("Fix clones DM a bad…")
    expect(result.length).toBe(20)
  })

  it("falls back to grapheme-safe slicing for CJK without spaces and long unbroken tokens", () => {
    // cjk-fixture
    const cjk = truncateChannelTitle("修复克隆体对话标题莫名截断的问题验证测试长标题", 10)
    // cjk-fixture
    expect(cjk).toBe("修复克隆体对话标题…")
    expect(cjk.length).toBe(10)

    const longWord = truncateChannelTitle(`hi ${"x".repeat(30)}`, 20)
    expect(longWord).toBe(`hi ${"x".repeat(16)}…`)
    expect(longWord.length).toBe(20)
  })

  it("never splits emoji surrogate pairs or grapheme clusters at the truncation boundary", () => {
    const emoji = truncateChannelTitle(`${"a".repeat(18)}😀tail`, 20)
    expect(emoji).toBe(`${"a".repeat(18)}…`)
    expect(emoji.length).toBeLessThanOrEqual(20)
    const beforeEllipsis = emoji.charCodeAt(emoji.length - 2)
    expect(beforeEllipsis < 0xd800 || beforeEllipsis > 0xdbff).toBe(true)
  })
})
