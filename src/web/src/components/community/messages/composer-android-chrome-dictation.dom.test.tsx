import { createElement } from "react"
import type { TiptapEditorHTMLElement } from "@tiptap/react"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { act, fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { Composer, type ComposerProps } from "./composer"

vi.hoisted(() => {
  Object.defineProperty(globalThis.navigator, "userAgent", {
    configurable: true,
    value:
      "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP1A.240305.019.A1; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.200 Mobile Safari/537.36",
  })
})

vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => false,
}))

const originalGetClientRects = Range.prototype.getClientRects
const originalGetBoundingClientRect = Range.prototype.getBoundingClientRect

beforeAll(() => {
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () => ({
      length: 0,
      item: () => null,
      [Symbol.iterator]: function* () {},
    }) as unknown as DOMRectList
  }
  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = () =>
      ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
  }
})

afterAll(() => {
  Range.prototype.getClientRects = originalGetClientRects
  Range.prototype.getBoundingClientRect = originalGetBoundingClientRect
})

function composerProps(overrides: Partial<ComposerProps> = {}): ComposerProps {
  return {
    channel: "general",
    context: "channel",
    members: [],
    sendContract: "accepted",
    onAcceptSend: () => true,
    ...overrides,
  } as ComposerProps
}

describe("Android Chromium WebView composer dictation stability", () => {
  it("skips chromeKludge Selection.collapse on 1st-character transient text diff, stale <br> focusNode, and fresh trailing <br>", async () => {
    const view = render(createElement(Composer, composerProps()))
    await waitFor(() => {
      expect(view.container.querySelector(".tiptap p")).not.toBeNull()
    })

    const editable = view.container.querySelector<TiptapEditorHTMLElement>(".tiptap")!
    const editor = editable.editor!
    const paragraph = editable.querySelector("p")!
    const initialBr = paragraph.querySelector("br.ProseMirror-trailingBreak")!
    expect(initialBr).not.toBeNull()
    editable.focus()

    // 1. Fresh browser-inserted trailing <br> after #text("你") with Selection on <p>@1
    const browserText = document.createTextNode("你")
    const freshBr = document.createElement("br")
    paragraph.replaceChildren(browserText, freshBr)
    const selection = window.getSelection()!
    selection.collapse(paragraph, 1)

    const collapseSpy = vi.spyOn(Selection.prototype, "collapse")
    const removeAllRangesSpy = vi.spyOn(Selection.prototype, "removeAllRanges")
    const setBaseAndExtentSpy = vi.spyOn(Selection.prototype, "setBaseAndExtent")
    const removedNodes: Node[] = []
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.removedNodes) removedNodes.push(node)
      }
    })
    observer.observe(paragraph, { childList: true })

    try {
      await act(async () => {
        ;(editor.view as unknown as { domObserver: { flush: () => void } }).domObserver.flush()
      })
      expect(editor.getText()).toBe("你")
      expect(paragraph.firstChild).toBe(browserText)
      expect(paragraph.lastChild).toBe(freshBr)
      expect(freshBr.className).toBe("ProseMirror-trailingBreak")
      expect(removedNodes).toEqual([])
      expect(collapseSpy).not.toHaveBeenCalled()
      expect(removeAllRangesSpy).not.toHaveBeenCalled()
      expect(setBaseAndExtentSpy).not.toHaveBeenCalled()

      // 2. Stale domSel.range.focusNode pointing to detached <br> during 1st-character commit
      await act(async () => {
        editor.commands.clearContent()
      })
      collapseSpy.mockClear()
      removeAllRangesSpy.mockClear()
      setBaseAndExtentSpy.mockClear()
      const detachedBr = paragraph.querySelector("br")!
      ;(editor.view as unknown as {
        domSel: { range: { anchorNode: Node; anchorOffset: number; focusNode: Node; focusOffset: number; eq: () => boolean } }
      }).domSel.range = {
        anchorNode: detachedBr,
        anchorOffset: 0,
        focusNode: detachedBr,
        focusOffset: 0,
        eq: () => false,
      }
      const nextText = document.createTextNode("好 ")
      paragraph.replaceChildren(nextText)
      collapseSpy.mockRestore()
      selection.collapse(nextText, 1)
      const collapseSpy2 = vi.spyOn(Selection.prototype, "collapse")
      try {
        await act(async () => {
          editor.view.dispatch(editor.state.tr.insertText("好", 1, 1))
        })
        expect(paragraph.firstChild).toBe(nextText)
        expect(nextText.nodeValue).toBe("好")
        expect(collapseSpy2).not.toHaveBeenCalled()
        expect(removeAllRangesSpy).not.toHaveBeenCalled()
        expect(setBaseAndExtentSpy).not.toHaveBeenCalled()
      } finally {
        collapseSpy2.mockRestore()
      }
    } finally {
      observer.disconnect()
      collapseSpy.mockRestore()
      removeAllRangesSpy.mockRestore()
      setBaseAndExtentSpy.mockRestore()
      view.unmount()
    }
  })

  it("honors Android composing caret at start/middle of composition and adopts <br> on empty revision without Selection.collapse", async () => {
    const view = render(createElement(Composer, composerProps()))
    await waitFor(() => {
      expect(view.container.querySelector(".tiptap p")).not.toBeNull()
    })

    const editable = view.container.querySelector<TiptapEditorHTMLElement>(".tiptap")!
    const editor = editable.editor!
    const paragraph = editable.querySelector("p")!
    editable.focus()

    await act(async () => {
      fireEvent.compositionStart(editable)
    })

    // Blink inserts "你好" during composition and places caret at offset 1 (mid-word)
    const compText = document.createTextNode("你好")
    paragraph.replaceChildren(compText)
    window.getSelection()!.collapse(compText, 1)

    const collapseSpy = vi.spyOn(Selection.prototype, "collapse")
    const removeAllRangesSpy = vi.spyOn(Selection.prototype, "removeAllRanges")
    const removedNodes: Node[] = []
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.removedNodes) removedNodes.push(node)
      }
    })
    observer.observe(paragraph, { childList: true })

    try {
      await act(async () => {
        ;(editor.view as unknown as { domObserver: { flush: () => void } }).domObserver.flush()
      })
      expect(editor.getText()).toBe("你好")
      expect(editor.state.selection.head).toBe(2)
      expect(collapseSpy).not.toHaveBeenCalled()
      expect(removeAllRangesSpy).not.toHaveBeenCalled()

      // Composition revision clears text back to empty and Blink inserts a fresh <br>
      const revisionBr = document.createElement("br")
      paragraph.replaceChildren(revisionBr)
      observer.takeRecords()
      collapseSpy.mockRestore()
      window.getSelection()!.collapse(paragraph, 0)
      removedNodes.length = 0
      const collapseSpy2 = vi.spyOn(Selection.prototype, "collapse")
      try {
        await act(async () => {
          ;(editor.view as unknown as { domObserver: { flush: () => void } }).domObserver.flush()
        })
        expect(editor.getText()).toBe("")
        expect(paragraph.firstChild).toBe(revisionBr)
        expect(revisionBr.className).toBe("ProseMirror-trailingBreak")
        expect(removedNodes).toEqual([])
        expect(collapseSpy2).not.toHaveBeenCalled()
        expect(removeAllRangesSpy).not.toHaveBeenCalled()
      } finally {
        collapseSpy2.mockRestore()
      }

      await act(async () => {
        fireEvent.compositionEnd(editable)
      })
    } finally {
      observer.disconnect()
      collapseSpy.mockRestore()
      removeAllRangesSpy.mockRestore()
      view.unmount()
    }
  })

  it("still repairs genuinely mismatched DOM selection via Selection.collapse", async () => {
    const view = render(createElement(Composer, composerProps()))
    await waitFor(() => {
      expect(view.container.querySelector(".tiptap p")).not.toBeNull()
    })

    const editable = view.container.querySelector<TiptapEditorHTMLElement>(".tiptap")!
    const editor = editable.editor!
    editable.focus()

    await act(async () => {
      editor.commands.insertContent("hello")
    })
    const textNode = editable.querySelector("p")!.firstChild as Text
    window.getSelection()!.collapse(textNode, 0)

    const collapseSpy = vi.spyOn(Selection.prototype, "collapse")
    try {
      await act(async () => {
        editor.commands.setTextSelection(6)
      })
      expect(collapseSpy).toHaveBeenCalled()
      expect(window.getSelection()!.focusOffset).toBe(5)
    } finally {
      collapseSpy.mockRestore()
      view.unmount()
    }
  })
})
