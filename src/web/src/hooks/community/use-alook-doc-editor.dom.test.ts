import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, renderHook, waitFor } from "@/test/react-dom-harness"
import { useAlookDocEditor } from "./use-alook-doc-editor"

describe("useAlookDocEditor IME composition stability", () => {
  it("keeps extensions/editorProps stable, guards composition keys/updates, and syncs on compositionend", async () => {
    const onDirtyChange = vi.fn()
    const onSave = vi.fn()
    const article = document.createElement("div")
    document.body.appendChild(article)
    const articleRef = { current: article }
    const { result, rerender, unmount } = renderHook(
      ({ initialMarkdown }: { initialMarkdown: string }) =>
        useAlookDocEditor({ initialMarkdown, saving: false, articleRef, onDirtyChange, onSave }),
      { initialProps: { initialMarkdown: "Hello" } },
    )

    await waitFor(() => { expect(result.current.editor).not.toBeNull() })
    const editor = result.current.editor!
    const setOptionsSpy = vi.spyOn(editor, "setOptions")
    const setPropsSpy = vi.spyOn(editor.view, "setProps")
    const updateStateSpy = vi.spyOn(editor.view, "updateState")

    try {
      rerender({ initialMarkdown: "Hello" })
      expect(setOptionsSpy).not.toHaveBeenCalled()
      expect(setPropsSpy).not.toHaveBeenCalled()
      expect(updateStateSpy).not.toHaveBeenCalled()

      // Open slash menu outside composition, then verify composition keys do not execute/dismiss slash.
      await act(async () => {
        editor.commands.setContent("/")
        editor.commands.focus("end")
      })
      await waitFor(() => { expect(result.current.slash).not.toBeNull() })
      onDirtyChange.mockClear()

      const composingEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
      Object.defineProperty(composingEnter, "isComposing", { value: true })
      const composingEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      Object.defineProperty(composingEsc, "isComposing", { value: true })
      await act(async () => {
        editor.view.dom.dispatchEvent(composingEnter)
        editor.view.dom.dispatchEvent(composingEsc)
      })
      expect(composingEnter.defaultPrevented).toBe(false)
      expect(composingEsc.defaultPrevented).toBe(false)
      expect(result.current.slash).not.toBeNull()

      // While view.composing is true, onUpdate / onSelectionUpdate skip slash recomputation until compositionend.
      Object.defineProperty(editor.view, "composing", { configurable: true, get: () => true })
      await act(async () => {
        editor.commands.insertContent("ni")
      })
      expect(result.current.slash?.query).toBe("")

      Reflect.deleteProperty(editor.view, "composing")
      await act(async () => {
        fireEvent.compositionEnd(editor.view.dom)
      })
      expect(result.current.slash?.query).toBe("ni")

      // Non-composing Cmd+S still triggers onSave cleanly.
      await act(async () => {
        fireEvent.keyDown(editor.view.dom, { key: "s", metaKey: true })
      })
      expect(onSave).toHaveBeenCalledOnce()
      expect(setOptionsSpy).not.toHaveBeenCalled()
    } finally {
      Reflect.deleteProperty(editor.view, "composing")
      setOptionsSpy.mockRestore()
      setPropsSpy.mockRestore()
      updateStateSpy.mockRestore()
      unmount()
      article.remove()
    }
  })

  it("skips dirty on empty composition and flushes edits on blur without compositionend", async () => {
    const onDirtyChange = vi.fn()
    const onSave = vi.fn()
    const article = document.createElement("div")
    document.body.appendChild(article)
    const articleRef = { current: article }
    const { result, unmount } = renderHook(() =>
      useAlookDocEditor({ initialMarkdown: "Clean", saving: false, articleRef, onDirtyChange, onSave }),
    )

    await waitFor(() => { expect(result.current.editor).not.toBeNull() })
    const editor = result.current.editor!

    try {
      // 1. Empty/cancelled composition (compositionstart -> compositionend with no doc edit) must NOT mark dirty.
      await act(async () => {
        fireEvent.compositionStart(editor.view.dom)
        fireEvent.compositionEnd(editor.view.dom)
      })
      expect(onDirtyChange).not.toHaveBeenCalled()

      // 2. Blur-commit while composing without compositionend MUST flush dirty state once.
      await act(async () => {
        fireEvent.compositionStart(editor.view.dom)
      })
      Object.defineProperty(editor.view, "composing", { configurable: true, get: () => true })
      await act(async () => {
        editor.commands.insertContent("!")
      })
      expect(onDirtyChange).not.toHaveBeenCalled()

      Reflect.deleteProperty(editor.view, "composing")
      await act(async () => {
        fireEvent.blur(editor.view.dom)
      })
      expect(onDirtyChange).toHaveBeenCalledExactlyOnceWith(true)

      // Subsequent stray compositionend after blur flush is a no-op.
      await act(async () => {
        fireEvent.compositionEnd(editor.view.dom)
      })
      expect(onDirtyChange).toHaveBeenCalledTimes(1)
    } finally {
      Reflect.deleteProperty(editor.view, "composing")
      unmount()
      article.remove()
    }
  })
})
