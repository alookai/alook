import { docJsonToMarkdown, markdownToDocJson, type DocNode } from "@alook/shared/doc-markdown"
import { render } from "@testing-library/react"
import { Editor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import { describe, expect, it } from "vitest"
import {
  DocTable,
  DocTableCell,
  DocTableHeader,
  DocTableRow,
} from "@/lib/community/doc/doc-tiptap-extensions"
import { AlookDocReader } from "./alook-doc-reader"
import styles from "./alook-doc-editorial.module.css"

const SAMPLE_TABLE_MD = [
  "# Schedule",
  "",
  "| Time | Slide | Beat | Cue |",
  "| --- | --- | --- | --- |",
  "| `00:00–01:00` | S1 | Warm, punchy opening hook | Ask the room! |",
  "| `01:00–03:30` | S2 | `pnpm --filter @alook/web exec playwright test src/test/e2e-ui/02-server-channel-message.spec.ts` | Live check |",
].join("\n")

describe("Alook Doc table scroll wrappers", () => {
  it("renders read-mode tables inside .tableScroll with semantic thead/tbody and inline code", () => {
    const doc = markdownToDocJson(SAMPLE_TABLE_MD)
    const { container } = render(
      <AlookDocReader
        title="Schedule"
        markdown={SAMPLE_TABLE_MD}
        parsedDoc={doc}
        fullscreen={false}
      />,
    )

    const scrollWrapper = container.querySelector(`.${styles.tableScroll}`)
    expect(scrollWrapper).not.toBeNull()
    const table = scrollWrapper?.querySelector("table")
    expect(table).not.toBeNull()
    const headers = Array.from(table?.querySelectorAll("thead th") ?? []).map((el) => el.textContent)
    expect(headers).toEqual(["Time", "Slide", "Beat", "Cue"])
    expect(table?.querySelector("tbody td code")?.textContent).toBe("00:00–01:00")
  })

  it("renders uppercase HTTPS links via MessageExternalLink with target=_blank and rel=noopener noreferrer", () => {
    const upperUrl = "HTTPS://art-test.alook.page/_pub/abc12345/hash/sig/index.html"
    const doc: DocNode = {
      type: "doc",
      content: [{
        type: "paragraph",
        content: [{ type: "text", text: "Artifact", marks: [{ type: "link", attrs: { href: upperUrl } }] }],
      }],
    }
    const { container } = render(
      <AlookDocReader title="Links" markdown="Artifact" parsedDoc={doc} fullscreen={false} />,
    )
    const anchor = container.querySelector("a[data-message-external-link]")
    expect(anchor).not.toBeNull()
    expect(anchor?.getAttribute("target")).toBe("_blank")
    expect(anchor?.getAttribute("rel")).toBe("noopener noreferrer")
    expect(anchor?.getAttribute("href")?.toLowerCase()).toBe(upperUrl.toLowerCase())
  })

  it("wraps TipTap DocTable in .tableWrapper and round-trips HTML and Markdown without wrapper duplication", () => {
    const initialDoc = markdownToDocJson(SAMPLE_TABLE_MD)
    const extensions = [StarterKit, DocTable, DocTableRow, DocTableHeader, DocTableCell]
    const editor = new Editor({
      extensions,
      content: initialDoc,
    })

    try {
      const wrapper = editor.view.dom.querySelector(".tableWrapper")
      expect(wrapper).not.toBeNull()
      const table = wrapper?.querySelector(":scope > table > tbody")
      expect(table).not.toBeNull()
      expect(wrapper?.querySelectorAll("tr")).toHaveLength(3)

      const serializedHtml = editor.getHTML()
      expect(serializedHtml).toContain("<table><tbody><tr>")
      expect(serializedHtml).not.toContain("tableWrapper")

      const reparsed = new Editor({
        extensions,
        content: serializedHtml,
      })
      try {
        expect(reparsed.view.dom.querySelectorAll(".tableWrapper")).toHaveLength(1)
        expect(reparsed.view.dom.querySelectorAll(".tableWrapper > table > tbody > tr")).toHaveLength(3)
        const roundTripMd = docJsonToMarkdown(reparsed.getJSON() as DocNode)
        expect(roundTripMd).toContain("| Time | Slide | Beat | Cue |")
        expect(roundTripMd).toContain("`00:00–01:00`")
      } finally {
        reparsed.destroy()
      }
    } finally {
      editor.destroy()
    }
  })
})
