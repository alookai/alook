import { createElement } from "react"
import type { TiptapEditorHTMLElement } from "@tiptap/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { tid } from "@/lib/community/testids"
import { Composer, type ComposerProps } from "./composer"

vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => false,
}))

const ZERO_DOM_RECT: DOMRect = {
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  width: 0,
  height: 0,
  x: 0,
  y: 0,
  toJSON: () => ({}),
}

let origGetClientRects: PropertyDescriptor | undefined
let origGetBoundingClientRect: PropertyDescriptor | undefined
let installedGetClientRects = false
let installedGetBoundingClientRect = false

beforeEach(() => {
  if (typeof Range === "undefined") return
  origGetClientRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects")
  origGetBoundingClientRect = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect")
  if (typeof Range.prototype.getClientRects !== "function") {
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      writable: true,
      value: () => ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      } as DOMRectList),
    })
    installedGetClientRects = true
  } else {
    installedGetClientRects = false
  }
  if (typeof Range.prototype.getBoundingClientRect !== "function") {
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      writable: true,
      value: () => ZERO_DOM_RECT,
    })
    installedGetBoundingClientRect = true
  } else {
    installedGetBoundingClientRect = false
  }
})

afterEach(() => {
  if (typeof Range === "undefined") return
  if (installedGetClientRects) {
    if (origGetClientRects) Object.defineProperty(Range.prototype, "getClientRects", origGetClientRects)
    else Reflect.deleteProperty(Range.prototype, "getClientRects")
  }
  if (installedGetBoundingClientRect) {
    if (origGetBoundingClientRect) {
      Object.defineProperty(Range.prototype, "getBoundingClientRect", origGetBoundingClientRect)
    } else {
      Reflect.deleteProperty(Range.prototype, "getBoundingClientRect")
    }
  }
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

describe("Composer first-character dictation & composition stability", () => {
  it("avoids setOptions/setProps/updateState re-renders and <p> DOM mutations on 1st character during dictation", async () => {
    const view = render(createElement(Composer, composerProps()))
    await waitFor(() => {
      expect(view.container.querySelector(".tiptap p")).not.toBeNull()
    })

    const editable = view.container.querySelector<TiptapEditorHTMLElement>(".tiptap")!
    const editor = editable.editor!
    const paragraph = editable.querySelector("p")!

    expect(editor).toBeDefined()
    expect(editable).toHaveAttribute("aria-label", "Message /general")
    expect(editable).toHaveAttribute("enterkeyhint", "enter")
    expect(paragraph.getAttribute("class")).toBeNull()
    expect(paragraph.getAttribute("data-placeholder")).toBeNull()

    const composerInput = view.getByTestId(tid.composerInput)
    const initialOverlay = view.container.querySelector('[data-slot="composer-placeholder"]')
    expect(initialOverlay).not.toBeNull()
    expect(initialOverlay).toHaveAttribute("aria-hidden", "true")
    expect(initialOverlay).toHaveAttribute("data-placeholder", "Message /general")
    expect(initialOverlay).toHaveAttribute("data-visible", "true")
    expect(initialOverlay).toHaveClass("chat-placeholder-overlay")
    expect(initialOverlay?.textContent).toBe("")
    expect(composerInput.textContent).toBe("")
    expect(editable.contains(initialOverlay)).toBe(false)

    editable.focus()
    expect(editable).toHaveFocus()

    const setOptionsSpy = vi.spyOn(editor, "setOptions")
    const setPropsSpy = vi.spyOn(editor.view, "setProps")
    const updateStateSpy = vi.spyOn(editor.view, "updateState")
    const paragraphAttrMutations: string[] = []
    const placeholderRemovals: Node[] = []
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "attributes" && record.attributeName) {
          paragraphAttrMutations.push(record.attributeName)
        }
      }
    })
    const wrapperObserver = new MutationObserver((records) => {
      for (const record of records) {
        for (const removed of record.removedNodes) {
          if (removed === initialOverlay) {
            placeholderRemovals.push(removed)
          }
        }
      }
    })
    observer.observe(paragraph, { attributes: true })
    wrapperObserver.observe(composerInput, { childList: true, subtree: true })

    try {
      await act(async () => {
        fireEvent.compositionStart(editable)
      })
      expect(view.container.querySelector('[data-slot="composer-placeholder"]')).toBe(initialOverlay)
      expect(initialOverlay).toHaveAttribute("data-visible", "false")
      expect(setOptionsSpy).not.toHaveBeenCalled()
      expect(setPropsSpy).not.toHaveBeenCalled()
      expect(updateStateSpy).not.toHaveBeenCalled()
      expect(editable).toHaveFocus()

      // Insert the 1st character (triggers editorHasContent false -> true & sendDisabled true -> false).
      // Reset updateStateSpy after the ProseMirror document transaction itself so we strictly assert
      // that React's resulting re-render invokes 0 setOptions/setProps/updateState calls.
      await act(async () => {
        editor.commands.insertContent("你")
        updateStateSpy.mockClear()
      })
      expect(setOptionsSpy).not.toHaveBeenCalled()
      expect(setPropsSpy).not.toHaveBeenCalled()
      expect(updateStateSpy).not.toHaveBeenCalled()
      expect(view.container.querySelector('[data-slot="composer-placeholder"]')).toBe(initialOverlay)
      expect(initialOverlay).toHaveAttribute("data-visible", "false")
      expect(editable).toHaveFocus()
      expect(paragraph.getAttribute("class")).toBeNull()
      expect(paragraph.getAttribute("data-placeholder")).toBeNull()

      await act(async () => {
        fireEvent.compositionEnd(editable)
      })
      expect(setOptionsSpy).not.toHaveBeenCalled()
      expect(setPropsSpy).not.toHaveBeenCalled()
      expect(updateStateSpy).not.toHaveBeenCalled()
      expect(view.container.querySelector('[data-slot="composer-placeholder"]')).toBe(initialOverlay)
      expect(initialOverlay).toHaveAttribute("data-visible", "false")

      // Clear content -> placeholder becomes visible again cleanly with empty composerInput textContent.
      await act(async () => {
        editor.commands.clearContent()
        updateStateSpy.mockClear()
      })
      expect(view.container.querySelector('[data-slot="composer-placeholder"]')).toBe(initialOverlay)
      expect(initialOverlay).toHaveAttribute("data-placeholder", "Message /general")
      expect(initialOverlay).toHaveAttribute("data-visible", "true")
      expect(composerInput.textContent).toBe("")
      expect(setOptionsSpy).not.toHaveBeenCalled()
      expect(setPropsSpy).not.toHaveBeenCalled()
      expect(updateStateSpy).not.toHaveBeenCalled()

      // Empty compositionstart -> hides overlay via CSS; empty compositionend -> restores visibility.
      await act(async () => {
        fireEvent.compositionStart(editable)
      })
      expect(initialOverlay).toHaveAttribute("data-visible", "false")
      await act(async () => {
        fireEvent.compositionEnd(editable)
      })
      expect(initialOverlay).toHaveAttribute("data-visible", "true")
      expect(composerInput.textContent).toBe("")

      // Dynamic placeholder prop updates overlay + aria-label without calling setOptions.
      await act(async () => {
        view.rerender(createElement(Composer, composerProps({ placeholder: "Ask anything" })))
      })
      expect(view.container.querySelector('[data-slot="composer-placeholder"]')).toBe(initialOverlay)
      expect(initialOverlay).toHaveAttribute("data-placeholder", "Ask anything")
      expect(initialOverlay).toHaveAttribute("data-visible", "true")
      expect(composerInput.textContent).toBe("")
      expect(editable).toHaveAttribute("aria-label", "Ask anything")
      expect(setOptionsSpy).not.toHaveBeenCalled()
      expect(setPropsSpy).not.toHaveBeenCalled()
      expect(updateStateSpy).not.toHaveBeenCalled()

      await act(async () => {
        await Promise.resolve()
      })
      expect(paragraphAttrMutations).toEqual([])
      expect(placeholderRemovals).toEqual([])
    } finally {
      observer.disconnect()
      wrapperObserver.disconnect()
      view.unmount()
    }
  })

  it("keeps setOptions silent on 1st character in forumThreadBody mode when onDirty triggers parent re-render", async () => {
    const onDirty = vi.fn()
    const view = render(createElement(Composer, {
      channel: "forum",
      context: "channel",
      members: [],
      sendContract: "deferred",
      mode: "forumThreadBody",
      placeholder: "What do you want to discuss?",
      onDeferredSubmit: async () => {},
      onDirty,
    }))
    await waitFor(() => {
      expect(view.container.querySelector(".tiptap p")).not.toBeNull()
    })

    const editable = view.container.querySelector<TiptapEditorHTMLElement>(".tiptap")!
    const editor = editable.editor!
    const paragraph = editable.querySelector("p")!
    const overlay = view.container.querySelector('[data-slot="composer-placeholder"]')
    expect(overlay).toHaveAttribute("data-placeholder", "What do you want to discuss?")
    expect(overlay).toHaveAttribute("data-visible", "true")
    expect(view.getByTestId(tid.composerInput).textContent).toBe("")

    const setOptionsSpy = vi.spyOn(editor, "setOptions")
    const setPropsSpy = vi.spyOn(editor.view, "setProps")
    const updateStateSpy = vi.spyOn(editor.view, "updateState")
    try {
      editable.focus()
      await act(async () => {
        editor.commands.insertContent("A")
        updateStateSpy.mockClear()
      })
      expect(onDirty).toHaveBeenCalledWith(true)
      expect(setOptionsSpy).not.toHaveBeenCalled()
      expect(setPropsSpy).not.toHaveBeenCalled()
      expect(updateStateSpy).not.toHaveBeenCalled()
      expect(view.container.querySelector('[data-slot="composer-placeholder"]')).toBe(overlay)
      expect(overlay).toHaveAttribute("data-visible", "false")
      expect(paragraph.getAttribute("class")).toBeNull()
      expect(paragraph.getAttribute("data-placeholder")).toBeNull()
      expect(editable).toHaveFocus()
    } finally {
      view.unmount()
    }
  })

  it("enables Send during active IME composition without compositionend and delivers on tap", async () => {
    const onAcceptSend = vi.fn(() => true)
    const view = render(createElement(Composer, composerProps({ onAcceptSend })))
    await waitFor(() => {
      expect(view.container.querySelector(".tiptap p")).not.toBeNull()
    })

    const editable = view.container.querySelector<TiptapEditorHTMLElement>(".tiptap")!
    const editor = editable.editor!
    const paragraph = editable.querySelector("p")!
    const sendButton = view.getByTestId(tid.composerSend)
    const overlay = view.container.querySelector('[data-slot="composer-placeholder"]')
    expect(sendButton).toBeDisabled()

    const setOptionsSpy = vi.spyOn(editor, "setOptions")
    const setPropsSpy = vi.spyOn(editor.view, "setProps")
    const updateStateSpy = vi.spyOn(editor.view, "updateState")
    try {
      editable.focus()
      await act(async () => {
        fireEvent.compositionStart(editable)
      })
      expect(editor.view.composing).toBe(true)

      await act(async () => {
        editor.commands.insertContent("你好世界") // cjk-fixture
        updateStateSpy.mockClear()
      })
      expect(sendButton).not.toBeDisabled()
      expect(overlay).toHaveAttribute("data-visible", "false")
      expect(setOptionsSpy).not.toHaveBeenCalled()
      expect(setPropsSpy).not.toHaveBeenCalled()
      expect(updateStateSpy).not.toHaveBeenCalled()
      expect(paragraph.getAttribute("class")).toBeNull()

      await act(async () => {
        fireEvent.click(sendButton)
        await Promise.resolve()
      })
      // cjk-fixture
      expect(onAcceptSend).toHaveBeenCalledExactlyOnceWith("你好世界", undefined, undefined)
      expect(sendButton).toBeDisabled()
      expect(overlay).toHaveAttribute("data-visible", "true")
    } finally {
      view.unmount()
    }
  })

  it("reconciles Send enablement, draft flush, and placeholder after silent ProseMirror endComposition", async () => {
    const onAcceptSend = vi.fn(() => true)
    const onDraftChange = vi.fn()
    const view = render(createElement(Composer, composerProps({ onAcceptSend, onDraftChange })))
    await waitFor(() => {
      expect(view.container.querySelector(".tiptap p")).not.toBeNull()
    })

    const editable = view.container.querySelector<TiptapEditorHTMLElement>(".tiptap")!
    const editor = editable.editor!
    const sendButton = view.getByTestId(tid.composerSend)
    const overlay = view.container.querySelector('[data-slot="composer-placeholder"]')
    expect(sendButton).toBeDisabled()

    try {
      editable.focus()
      await act(async () => {
        fireEvent.compositionStart(editable)
      })
      expect(editor.view.composing).toBe(true)
      onDraftChange.mockClear()

      // Simulate ProseMirror endComposition: forceFlush fires onUpdate while view.composing is still true,
      // then clearComposition clears view.input.composing = false without emitting compositionend.
      await act(async () => {
        editor.commands.insertContent("语音测试") // cjk-fixture
        ;(editor.view as unknown as { input: { composing: boolean } }).input.composing = false
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(sendButton).not.toBeDisabled()
      expect(onDraftChange).toHaveBeenCalledTimes(1)

      // Clearing content restores placeholder, proving isComposingRef was not stranded true.
      await act(async () => {
        editor.commands.clearContent()
      })
      expect(sendButton).toBeDisabled()
      expect(overlay).toHaveAttribute("data-visible", "true")
    } finally {
      view.unmount()
    }
  })

  it("reconciles Send enablement when compositionend fires before ProseMirror flushes pending DOM text", async () => {
    const onAcceptSend = vi.fn(() => true)
    const view = render(createElement(Composer, composerProps({ onAcceptSend })))
    await waitFor(() => {
      expect(view.container.querySelector(".tiptap p")).not.toBeNull()
    })

    const editable = view.container.querySelector<TiptapEditorHTMLElement>(".tiptap")!
    const paragraph = editable.querySelector("p")!
    const sendButton = view.getByTestId(tid.composerSend)
    const overlay = view.container.querySelector('[data-slot="composer-placeholder"]')
    expect(sendButton).toBeDisabled()

    try {
      editable.focus()
      await act(async () => {
        fireEvent.compositionStart(editable)
        paragraph.textContent = "语音输入" // cjk-fixture
        fireEvent.compositionEnd(editable)
        await Promise.resolve()
        await Promise.resolve()
      })

      await waitFor(() => {
        expect(sendButton).not.toBeDisabled()
      })
      expect(overlay).toHaveAttribute("data-visible", "false")

      await act(async () => {
        fireEvent.click(sendButton)
        await Promise.resolve()
      })
      // cjk-fixture
      expect(onAcceptSend).toHaveBeenCalledExactlyOnceWith("语音输入", undefined, undefined)
    } finally {
      view.unmount()
    }
  })

  it("marks forumThreadBody dirty on first dictated character while still composing", async () => {
    const onDirty = vi.fn()
    const view = render(createElement(Composer, {
      channel: "forum",
      context: "channel",
      members: [],
      sendContract: "deferred",
      mode: "forumThreadBody",
      placeholder: "What do you want to discuss?",
      onDeferredSubmit: async () => {},
      onDirty,
    }))
    await waitFor(() => {
      expect(view.container.querySelector(".tiptap p")).not.toBeNull()
    })

    const editable = view.container.querySelector<TiptapEditorHTMLElement>(".tiptap")!
    const editor = editable.editor!
    const setOptionsSpy = vi.spyOn(editor, "setOptions")
    const setPropsSpy = vi.spyOn(editor.view, "setProps")
    const updateStateSpy = vi.spyOn(editor.view, "updateState")
    try {
      editable.focus()
      await act(async () => {
        fireEvent.compositionStart(editable)
        editor.commands.insertContent("讨论内容") // cjk-fixture
        updateStateSpy.mockClear()
      })
      expect(onDirty).toHaveBeenCalledExactlyOnceWith(true)
      expect(setOptionsSpy).not.toHaveBeenCalled()
      expect(setPropsSpy).not.toHaveBeenCalled()
      expect(updateStateSpy).not.toHaveBeenCalled()
    } finally {
      view.unmount()
    }
  })
})
