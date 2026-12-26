import { describe, expect, it } from "vitest"
import { unified } from "unified"
import remarkParse from "remark-parse"
import type { Root } from "mdast"
import { CHAT_REMARK_PLUGINS } from "./chat-markdown"
import { isGenUiFile, MAX_GENUI_BYTES, replaceGenUiMarkers, selectGenUiPreviews } from "./genui-preview"
import { selectHtmlPreviews } from "./html-preview"

const parser = unified().use(remarkParse).use(CHAT_REMARK_PLUGINS).freeze()

describe("genui-preview markers", () => {
  it("matches .jsx, .ui, and .genui attachments with allowed content types only", () => {
    expect(isGenUiFile("card.jsx", "text/jsx; charset=utf-8")).toBe(true)
    expect(isGenUiFile("card.ui", "text/plain")).toBe(true)
    expect(isGenUiFile("card.genui", "application/octet-stream")).toBe(true)
    expect(isGenUiFile("CARD.JSX", "")).toBe(true)
    expect(isGenUiFile("card.jsx", null)).toBe(true)
    expect(isGenUiFile("card.html", "text/html")).toBe(false)
    expect(isGenUiFile("card.jsx", "image/png")).toBe(false)
    expect(isGenUiFile("card.tsx", "text/plain")).toBe(false)
  })

  it("selects standalone [alook-ui](id) markers and replaces them with genuipreview mdast nodes", () => {
    const att = { id: "ui_1", name: "plan.jsx", contentType: "text/jsx", sizeBytes: 1200 }
    const text = "Pick a rollout option:\n\n[alook-ui](ui_1)\n\n> [alook-ui](ui_1)"
    const selected = selectGenUiPreviews(text, [att])
    expect([...selected.keys()]).toEqual(["ui_1"])

    const tree = parser.runSync(parser.parse(text)) as Root
    const replaced = replaceGenUiMarkers(tree, { text, attachments: [att] })
    expect([...replaced.keys()]).toEqual(["ui_1"])
    expect(tree.children.some((node) => node.type === "genuiPreview" && node.data.hProperties.dataAttachmentId === "ui_1")).toBe(true)
  })

  it("ignores inline, titled, code-fenced, missing, and oversized attachments", () => {
    const valid = { id: "ui_1", name: "card.jsx", contentType: "text/jsx", sizeBytes: 500 }
    const tooBig = { id: "ui_big", name: "big.jsx", contentType: "text/jsx", sizeBytes: MAX_GENUI_BYTES + 1 }

    expect(selectGenUiPreviews("prefix[alook-ui](ui_1)", [valid]).size).toBe(0)
    expect(selectGenUiPreviews("[alook-ui](ui_1)suffix", [valid]).size).toBe(0)
    expect(selectGenUiPreviews('[alook-ui](ui_1 "title")', [valid]).size).toBe(0)
    expect(selectGenUiPreviews("```\n[alook-ui](ui_1)\n```", [valid]).size).toBe(0)
    expect(selectGenUiPreviews("[alook-ui](missing)", [valid]).size).toBe(0)
    expect(selectGenUiPreviews("[alook-ui](ui_big)", [tooBig]).size).toBe(0)
    expect(selectGenUiPreviews("plain text", [valid]).size).toBe(0)
    expect(selectGenUiPreviews("[alook-ui](ui_1)", []).size).toBe(0)
  })

  it("short-circuits non-matching, oversized, or unreferenced markers without losing valid markdown selection", () => {
    const png = { id: "png_1", name: "shot.png", contentType: "image/png", sizeBytes: 1000 }
    const ui = { id: "ui_1", name: "a.jsx", contentType: "text/jsx", sizeBytes: 400 }
    const html = { id: "html_1", name: "preview.html", contentType: "text/html", sizeBytes: 1200 }

    expect(selectGenUiPreviews("[alook-ui](png_1)", [png]).size).toBe(0)
    expect(selectGenUiPreviews("[alook-ui](other_id)", [ui]).size).toBe(0)
    expect([...selectGenUiPreviews("- item\n  ```\n\n[alook-ui](ui_1)", [ui]).keys()]).toEqual(["ui_1"])
    expect([...selectHtmlPreviews("Intro\n\n[alook-html-preview](html_1)", [html]).keys()]).toEqual(["html_1"])
  })
})
