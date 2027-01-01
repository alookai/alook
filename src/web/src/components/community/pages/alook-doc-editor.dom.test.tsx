import { describe, expect, it, vi } from "vitest"
import { docJsonToMarkdown, type DocNode } from "@alook/shared/doc-markdown-ast"
import { fireEvent, render } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { AlookDocEditor } from "./alook-doc-editor"

const focusMock = vi.fn()
const capturedInitialDocs: Array<DocNode | undefined> = []

vi.mock("@tiptap/react", () => ({
  EditorContent: () => null,
}))

vi.mock("@tiptap/react/menus", () => ({
  BubbleMenu: () => null,
}))

vi.mock("@/hooks/community/use-alook-doc-editor", () => ({
  useAlookDocEditor: (opts: { initialDoc?: DocNode }) => {
    capturedInitialDocs.push(opts.initialDoc)
    return {
    editor: {
      commands: { focus: focusMock },
      isActive: () => false,
      chain: () => ({
        focus: () => ({
          toggleBold: () => ({ run: vi.fn() }),
          toggleItalic: () => ({ run: vi.fn() }),
          toggleCode: () => ({ run: vi.fn() }),
          toggleStrike: () => ({ run: vi.fn() }),
          unsetLink: () => ({ run: vi.fn() }),
        }),
      }),
    },
    slash: null,
    slashIndex: 0,
    filteredSlash: [],
    linkDraftOpen: false,
    linkDraftUrl: "",
    setLinkDraftOpen: vi.fn(),
    setLinkDraftUrl: vi.fn(),
    executeSlashItem: vi.fn(),
    applyLink: vi.fn(),
    }
  },
}))

describe("AlookDocEditor title IME keydown guard", () => {
  it("ignores Cmd+S and Enter during IME composition (keyCode 229) and handles clean keys", () => {
    focusMock.mockClear()
    const onSave = vi.fn()
    const view = render(
      <AlookDocEditor
        title="Spec"
        fullscreen={false}
        saving={false}
        onTitleChange={vi.fn()}
        onDirtyChange={vi.fn()}
        onSave={onSave}
      />,
    )
    const input = view.getByTestId(tid.docTitleInput)

    fireEvent.keyDown(input, { key: "s", metaKey: true, keyCode: 229 })
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
    expect(onSave).not.toHaveBeenCalled()
    expect(focusMock).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: "s", metaKey: true })
    expect(onSave).toHaveBeenCalledOnce()

    fireEvent.keyDown(input, { key: "Enter" })
    expect(focusMock).toHaveBeenCalledWith("start")
    view.unmount()
  })

  it("preserves fenced mermaid code blocks losslessly as raw codeBlock nodes in edit mode and serialization", () => {
    capturedInitialDocs.length = 0
    const mermaidChart = "flowchart LR\n  Reader[Doc Reader] --> Engine[@streamdown/mermaid]\n  Engine --> SVG"
    const initialDoc: DocNode = {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "System Flow" }] },
        { type: "codeBlock", attrs: { language: "mermaid" }, content: [{ type: "text", text: mermaidChart }] },
      ],
    }

    const view = render(
      <AlookDocEditor
        title="Mermaid Spec"
        initialDoc={initialDoc}
        fullscreen={false}
        saving={false}
        onTitleChange={vi.fn()}
        onDirtyChange={vi.fn()}
        onSave={vi.fn()}
      />,
    )

    expect(capturedInitialDocs[0]).toEqual(initialDoc)
    expect(docJsonToMarkdown(initialDoc)).toBe(
      `## System Flow\n\n\`\`\`mermaid\n${mermaidChart}\n\`\`\`\n`,
    )
    view.unmount()
  })
})
