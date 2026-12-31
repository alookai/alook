import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { describe, expect, it } from "vitest"
import {
  formatAttachmentSize,
  formatCodeLanguageLabel,
  resolveAttachmentPresentation,
  resolveCodeFenceLanguage,
  resolveMediaContentType,
  type AttachmentPresentation,
} from "./attachment-presentation"

const presentation = (
  category: AttachmentPresentation["category"],
  previewKind: AttachmentPresentation["previewKind"],
  shikiLanguage: AttachmentPresentation["shikiLanguage"] = null,
): AttachmentPresentation => ({ category, previewKind, shikiLanguage })

describe("resolveAttachmentPresentation", () => {
  it.each([
    ["report.pdf", "application/pdf", presentation("pdf", "pdf")],
    ["sheet.bin", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", presentation("spreadsheet", null)],
    ["slides.bin", "application/vnd.ms-powerpoint", presentation("presentation", null)],
    ["voice.bin", "audio/mpeg", presentation("audio", null)],
    ["clip.bin", "video/mp4", presentation("video", null)],
    ["data.bin", "application/json; charset=utf-8", presentation("code", "code", "json")],
    ["readme.bin", "text/markdown", presentation("text", "markdown")],
    ["notes.bin", "text/plain", presentation("text", "text")],
    ["page.bin", "text/html", presentation("code", "code", "html")],
    ["vector.bin", "image/svg+xml", presentation("code", "code", "xml")],
    ["component.bin", "text/mdx", presentation("code", "code", "mdx")],
  ])("uses MIME for %s", (filename, contentType, expected) => {
    expect(resolveAttachmentPresentation(filename, contentType)).toEqual(expected)
  })

  it.each([
    ["README.md", undefined, presentation("text", "markdown")],
    ["config.json", "application/octet-stream", presentation("code", "code", "json")],
    [".env.local", "", presentation("code", "code", "dotenv")],
    ["Dockerfile", "binary/octet-stream", presentation("code", "code", "dockerfile")],
    ["GNUmakefile", undefined, presentation("code", "code", "makefile")],
    ["report.pdf", "application/octet-stream", presentation("pdf", "pdf")],
    ["deck.pptx", undefined, presentation("presentation", null)],
    ["bundle.zip", "binary/octet-stream", presentation("archive", null)],
  ])("falls back to the filename for generic MIME: %s", (filename, contentType, expected) => {
    expect(resolveAttachmentPresentation(filename, contentType)).toEqual(expected)
  })

  it.each([
    ["js", "javascript"],
    ["jsx", "jsx"],
    ["ts", "typescript"],
    ["tsx", "tsx"],
    ["css", "css"],
    ["scss", "scss"],
    ["sql", "sql"],
    ["sh", "bash"],
    ["py", "python"],
    ["rb", "ruby"],
    ["go", "go"],
    ["rs", "rust"],
    ["java", "java"],
    ["c", "c"],
    ["h", "c"],
    ["cpp", "cpp"],
    ["yaml", "yaml"],
    ["yml", "yaml"],
    ["toml", "toml"],
    ["ini", "ini"],
    ["conf", "ini"],
    ["env", "dotenv"],
    ["xml", "xml"],
    ["json", "json"],
    ["jsonl", "jsonl"],
    ["cs", "csharp"],
    ["php", "php"],
    ["kt", "kotlin"],
    ["swift", "swift"],
    ["vue", "vue"],
    ["svelte", "svelte"],
    ["graphql", "graphql"],
    ["gql", "graphql"],
    ["proto", "proto"],
    ["tf", "hcl"],
    ["hcl", "hcl"],
    ["diff", "diff"],
    ["patch", "diff"],
    ["html", "html"],
    ["htm", "html"],
    ["svg", "xml"],
    ["mdx", "mdx"],
    ["log", "log"],
  ])("maps .%s to the %s grammar", (extension, language) => {
    expect(resolveAttachmentPresentation(`source.${extension}`, "application/octet-stream"))
      .toEqual(presentation("code", "code", language as AttachmentPresentation["shikiLanguage"]))
  })

  it("keeps plain text readable without a grammar", () => {
    expect(resolveAttachmentPresentation("notes.txt", "application/octet-stream"))
      .toEqual(presentation("text", "text"))
  })

  it.each([
    ["README.md", "text/plain", presentation("text", "markdown")],
    ["notes.txt", "text/plain; charset=utf-8", presentation("text", "text")],
    ["source.ts", "text/plain", presentation("code", "code", "typescript")],
    ["Dockerfile", "text/plain", presentation("code", "code", "dockerfile")],
  ])("uses a known text/code filename to refine weak MIME: %s", (filename, contentType, expected) => {
    expect(resolveAttachmentPresentation(filename, contentType)).toEqual(expected)
  })

  it.each([
    ["archive.zip", "text/plain"],
    ["photo.png", "text/plain"],
    ["report.pdf", "text/plain"],
  ])("does not let weak MIME promote a non-text extension: %s", (filename, contentType) => {
    expect(resolveAttachmentPresentation(filename, contentType))
      .toEqual(presentation("text", "text"))
  })

  it("does not let a misleading filename override a specific MIME", () => {
    expect(resolveAttachmentPresentation("payload.html", "application/pdf"))
      .toEqual(presentation("pdf", "pdf"))
    expect(resolveAttachmentPresentation("payload.md", "application/pdf"))
      .toEqual(presentation("pdf", "pdf"))
    expect(resolveAttachmentPresentation("payload.ts", "application/x-custom"))
      .toEqual(presentation("unknown", null))
  })

  it.each([
    ["voice.mp3", "audio/mpeg", "audio"],
    ["voice.wav", "audio/wav", "audio"],
    ["voice.m4a", "audio/mp4", "audio"],
    ["voice.ogg", "audio/ogg", "audio"],
    ["clip.mp4", "video/mp4", "video"],
    ["clip.webm", "video/webm", "video"],
    ["clip.mov", "video/quicktime", "video"],
  ])("classifies media MIME for %s", (filename, contentType, category) => {
    expect(resolveAttachmentPresentation(filename, contentType))
      .toEqual(presentation(category as AttachmentPresentation["category"], null))
  })

  it.each([
    ["voice.mp3", "audio"],
    ["voice.wav", "audio"],
    ["voice.m4a", "audio"],
    ["voice.ogg", "audio"],
    ["clip.mp4", "video"],
    ["clip.webm", "video"],
    ["clip.mov", "video"],
  ])("uses generic-MIME media fallback for %s", (filename, category) => {
    expect(resolveAttachmentPresentation(filename, "application/octet-stream"))
      .toEqual(presentation(category as AttachmentPresentation["category"], null))
  })

  it("keeps a specific non-media MIME authoritative over media extensions", () => {
    expect(resolveAttachmentPresentation("report.mp4", "application/pdf"))
      .toEqual(presentation("pdf", "pdf"))
    expect(resolveAttachmentPresentation("archive.mp3", "application/zip"))
      .toEqual(presentation("archive", null))
  })

  it.each([
    ["voice.mp3", "application/octet-stream", "audio/mpeg"],
    ["voice.wav", "", "audio/wav"],
    ["voice.m4a", undefined, "audio/mp4"],
    ["voice.ogg", "binary/octet-stream", "audio/ogg"],
    ["clip.mp4", "application/octet-stream", "video/mp4"],
    ["clip.webm", undefined, "video/webm"],
    ["clip.mov", "", "video/quicktime"],
    ["anything.bin", "video/mp4; codecs=avc1", "video/mp4"],
  ])("resolves a browser media type for %s", (filename, contentType, expected) => {
    expect(resolveMediaContentType(filename, contentType)).toBe(expected)
  })

  it("does not derive a media response type from a misleading specific MIME", () => {
    expect(resolveMediaContentType("report.mp4", "application/pdf")).toBeNull()
  })
})

describe("formatAttachmentSize", () => {
  it("formats bytes with stable binary units and non-breaking spaces", () => {
    expect(formatAttachmentSize(0)).toBe("0\u00A0B")
    expect(formatAttachmentSize(1536)).toBe("1.5\u00A0KB")
    expect(formatAttachmentSize(2 * 1024 * 1024)).toBe("2.0\u00A0MB")
  })
})

describe("resolveCodeFenceLanguage and formatCodeLanguageLabel", () => {
  it.each([
    ["ts", "typescript"],
    ["TSX", "tsx"],
    [" js ", "javascript"],
    ["sh", "bash"],
    ["shell", "bash"],
    ["py", "python"],
    ["rs", "rust"],
    ["yml", "yaml"],
    ["c++", "cpp"],
    ["c#", "csharp"],
    ["docker", "dockerfile"],
    ["tf", "hcl"],
    ["jsonc", "json"],
    ["ndjson", "jsonl"],
    ["h", "c"],
    ["", null],
    ["   ", null],
    [undefined, null],
    [null, null],
    ["unknown-lang", null],
  ])("maps fence tag %s -> %s", (raw, expected) => {
    expect(resolveCodeFenceLanguage(raw)).toBe(expected)
  })

  it("formats resolved language labels, raw unknown tags, and fallbacks", () => {
    expect(formatCodeLanguageLabel("typescript")).toBe("TypeScript")
    expect(formatCodeLanguageLabel("bash")).toBe("Shell")
    expect(formatCodeLanguageLabel("json")).toBe("JSON")
    expect(formatCodeLanguageLabel("diff")).toBe("Diff")
    expect(formatCodeLanguageLabel("dotenv")).toBe("Environment")
    expect(formatCodeLanguageLabel("html")).toBe("HTML source")
    expect(formatCodeLanguageLabel("ini")).toBe("Config")
    expect(formatCodeLanguageLabel("jsonl")).toBe("JSON Lines")
    expect(formatCodeLanguageLabel("log")).toBe("Log")
    expect(formatCodeLanguageLabel("mdx")).toBe("MDX source")
    expect(formatCodeLanguageLabel("xml")).toBe("XML source")
    expect(formatCodeLanguageLabel(null, "  zig  ")).toBe("zig")
    expect(formatCodeLanguageLabel(null, "   ")).toBe("Plain text")
    expect(formatCodeLanguageLabel(null, undefined, "Code")).toBe("Code")

    try {
      setLocale("zh-CN", { reload: false })
      expect(formatCodeLanguageLabel("diff")).toBe(m.community_messages_media_lang_diff())
      expect(formatCodeLanguageLabel("dotenv")).toBe(m.community_messages_media_lang_env())
      expect(formatCodeLanguageLabel("ini")).toBe(m.community_messages_media_lang_config())
      expect(formatCodeLanguageLabel("log")).toBe(m.community_messages_media_lang_log())
      expect(formatCodeLanguageLabel(null, "")).toBe(m.community_messages_media_lang_plain_text())
    } finally {
      setLocale("en", { reload: false })
    }
  })
})

describe("HTML preview attachment identity", () => {
  it("keeps a canonical attachment ID in the display projection", async () => {
    const { presentMessageAttachment } = await import("./attachment-presentation")
    expect(presentMessageAttachment({
      id: "html-id",
      name: "page.html",
      url: "/attachment/html-id",
      contentType: "text/html",
      sizeBytes: 1024,
      thumbnailUrl: null,
      width: null,
      height: null,
    })).toEqual({
      id: "html-id",
      kind: "file",
      name: "page.html",
      url: "/attachment/html-id",
      contentType: "text/html",
      sizeBytes: 1024,
      size: "1.0\u00A0KB",
    })
  })

  it("preserves thumbnailUrl, width, and height on video FileAttachments and appends video thumbnails for octet-stream", async () => {
    const { presentMessageAttachment } = await import("./attachment-presentation")
    const { appendGeneratedThumbnail } = await import("./attachment-upload")
    expect(presentMessageAttachment({
      id: "vid-1",
      name: "demo.mp4",
      url: "/api/community/channels/c1/attachments/vid-1",
      contentType: "application/octet-stream",
      sizeBytes: 2048,
      thumbnailUrl: "/api/community/channels/c1/attachments/vid-1/thumbnail",
      width: 1280,
      height: 720,
    })).toEqual({
      id: "vid-1",
      kind: "file",
      name: "demo.mp4",
      url: "/api/community/channels/c1/attachments/vid-1",
      contentType: "application/octet-stream",
      sizeBytes: 2048,
      size: "2.0\u00A0KB",
      thumbnailUrl: "/api/community/channels/c1/attachments/vid-1/thumbnail",
      width: 1280,
      height: 720,
    })

    const thumb = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" })
    const formVideo = new FormData()
    expect(appendGeneratedThumbnail(formVideo, "application/octet-stream", thumb, "demo.mp4")).toBe(true)
    expect(formVideo.get("thumbnail")).toBeTruthy()
    const formArchive = new FormData()
    expect(appendGeneratedThumbnail(formArchive, "application/octet-stream", thumb, "archive.zip")).toBe(false)
    expect(formArchive.get("thumbnail")).toBeNull()
  })
})
