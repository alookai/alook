import { EditorContent } from "@tiptap/react"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { useComposerController } from "./use-composer-controller"

describe("Compose native editor paste admission", () => {
  it("consumes file clipboard data before generic parsing and still parses ordinary HTML", async () => {
    let current!: ReturnType<typeof useComposerController>
    function Capture() {
      current = useComposerController({ channel: "general", context: "channel", members: [], hideEmoji: true, sendContract: "accepted", onAcceptSend: () => false }, null)
      return <EditorContent editor={current.editor} />
    }
    const view = renderCommunity(<Capture />)
    await waitFor(() => expect(current.editor?.view.dom).toBeDefined())
    const editor = current.editor!
    const parseHtml = vi.fn((html: string) => html)
    editor.setOptions({ editorProps: { ...editor.options.editorProps, transformPastedHTML: parseHtml } })
    const file = new File(["document"], "clipboard.txt", { type: "text/plain" })
    const readClipboard = vi.fn(() => { throw new Error("File paste must not read/parse text or HTML") })
    await act(async () => {
      fireEvent.paste(editor.view.dom, { clipboardData: { items: [{ kind: "file", getAsFile: () => file }], getData: readClipboard } })
    })
    await waitFor(() => expect(current.pendingFiles.map(item => item.file)).toEqual([file]))
    expect(readClipboard).not.toHaveBeenCalled()
    expect(parseHtml).not.toHaveBeenCalled()
    expect(editor.isEmpty).toBe(true)

    editor.setOptions({ editorProps: { ...editor.options.editorProps, transformPastedHTML: parseHtml } })
    await act(async () => {
      fireEvent.paste(editor.view.dom, { clipboardData: { items: [], getData: (type: string) => type === "text/html" ? "<p><strong>Ordinary HTML</strong></p>" : "Ordinary HTML" } })
    })
    expect(parseHtml).toHaveBeenCalledOnce()
    expect(editor.getText()).toBe("Ordinary HTML")
    expect(editor.getHTML()).toBe("<p>Ordinary HTML</p>")
    view.unmount()
  })

  it("blocks file paste, long-paste-to-markdown attachment, and drag-and-drop when hideAttach is true", async () => {
    let current!: ReturnType<typeof useComposerController>
    function Capture() {
      current = useComposerController({
        channel: "general",
        context: "channel",
        members: [],
        hideAttach: true,
        hideEmoji: true,
        sendContract: "accepted",
        onAcceptSend: () => false,
      }, null)
      return <EditorContent editor={current.editor} />
    }
    const view = renderCommunity(<Capture />)
    await waitFor(() => expect(current.editor?.view.dom).toBeDefined())
    const editor = current.editor!

    const file = new File(["secret"], "blocked.png", { type: "image/png" })
    await act(async () => {
      fireEvent.paste(editor.view.dom, {
        clipboardData: { items: [{ kind: "file", getAsFile: () => file }], getData: () => "" },
      })
    })
    expect(current.pendingFiles).toEqual([])
    expect(editor.isEmpty).toBe(true)

    const longText = "a".repeat(1_005)
    await act(async () => {
      fireEvent.paste(editor.view.dom, {
        clipboardData: { items: [], getData: (type: string) => (type === "text/plain" ? longText : "") },
      })
    })
    expect(current.pendingFiles).toEqual([])
    expect(editor.getText()).toBe(longText)

    const dropEvent = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      dataTransfer: { files: [file], types: ["Files"] },
    }
    await act(async () => {
      current.onDragEnter(dropEvent as never)
      current.onDragOver(dropEvent as never)
      current.onDrop(dropEvent as never)
    })
    expect(dropEvent.preventDefault).toHaveBeenCalledTimes(3)
    expect(dropEvent.stopPropagation).toHaveBeenCalledTimes(3)
    expect(current.dragging).toBe(false)
    expect(current.pendingFiles).toEqual([])
    view.unmount()
  })
})
