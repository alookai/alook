import resolvedRawInput0 from "../../../../app/community-globals.css?raw"
import { createElement, type ReactNode } from "react"
import type { Editor } from "@tiptap/react"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { act, createMatchMediaMock, fireEvent, installMatchMediaMock, render, setupUser, waitFor } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({
  mentionProps: vi.fn(),
  channelProps: vi.fn(),
}))

vi.mock("@tiptap/react", () => ({
  EditorContent: (props: Record<string, unknown>) =>
    createElement("div", { ...props, "data-editor-content": "" }),
}))
vi.mock("@/components/icons/lucide", () => ({
  Camera: (props: Record<string, unknown>) => createElement("span", { ...props, "data-camera-icon": "" }),
  CheckIcon: (props: Record<string, unknown>) => createElement("span", { ...props, "data-check-icon": "" }),
  ChevronRightIcon: (props: Record<string, unknown>) => createElement("span", { ...props, "data-chevron-right-icon": "" }),
  FileIcon: (props: Record<string, unknown>) => createElement("span", { ...props, "data-file-icon": "" }),
  ImageIcon: (props: Record<string, unknown>) =>
    createElement("span", { ...props, "data-image-icon": "" }),
  LoaderCircle: (props: Record<string, unknown>) =>
    createElement("span", { ...props, "data-loader-circle-icon": "" }),
  PlusCircle: (props: Record<string, unknown>) =>
    createElement("span", { ...props, "data-plus-icon": "" }),
  Sticker: (props: Record<string, unknown>) => createElement("span", { ...props, "data-sticker-icon": "" }),
  X: (props: Record<string, unknown>) => createElement("span", { ...props, "data-x-icon": "" }),
}))
vi.mock("@/components/ui/skeleton", () => ({
  Skeleton: (props: Record<string, unknown>) => createElement("div", { ...props, "data-skeleton": "" }),
}))
vi.mock("./memes-popover-content", () => ({
  MemesPopoverContent: (props: { onClose?: () => void }) =>
    createElement("div", { "data-memes-popover": "" },
      createElement("button", { type: "button", onClick: props.onClose }, "Close memes")),
}))
vi.mock("./composer-suggestion-popups", () => ({
  CommunityMentionList: (props: Record<string, unknown>) => {
    mocks.mentionProps(props)
    return createElement("div", { "data-mention-popup": "" })
  },
  ChannelRefList: (props: Record<string, unknown>) => {
    mocks.channelProps(props)
    return createElement("div", { "data-channel-popup": "" })
  },
}))

import {
  ComposerSkeleton,
  ComposerView,
  shouldShowMobileAttachmentMenu,
  type ComposerViewProps,
} from "./composer-view"
import type { PendingFile } from "@/hooks/use-file-attachments"
import {
  EMPTY_CHANNEL_REF_STATE,
} from "@/lib/community/messages/channel-ref-extension"
import { EMPTY_MENTION_STATE } from "@/lib/community/messages/mention-extension"
import { tid } from "@/lib/community/testids"

function baseProps(
  overrides: Partial<ComposerViewProps> = {},
): ComposerViewProps {
  return {
    isForumThreadBody: false,
    dragging: false,
    onDragEnter: vi.fn(),
    onDragLeave: vi.fn(),
    onDragOver: vi.fn(),
    onDrop: vi.fn(),
    mentionPopup: EMPTY_MENTION_STATE,
    mentionPresentation: { status: "ready" },
    channelRefPopup: EMPTY_CHANNEL_REF_STATE,
    pendingFiles: [],
    removePendingFile: vi.fn(),
    fileInputRef: { current: null },
    onFileSelect: vi.fn(),
    editor: null,
    hideAttach: false,
    showSend: false,
    sendDisabled: true,
    onSend: vi.fn(),
    onUploadFile: vi.fn(),
    ...overrides,
  }
}

describe("ComposerView", () => {
  it.each([
    { pointer: "mouse", key: "MouseLeft" },
    { pointer: "touch", key: "TouchA" },
  ])("preserves the focused draft and caret through a primary $pointer attachment press", async ({ key }) => {
    const user = setupUser()
    const onUploadFile = vi.fn()
    const view = render(createElement(ComposerView, baseProps({
      editor: { isFocused: true } as Editor,
      editorContent: createElement("div", { contentEditable: true, role: "textbox", "aria-label": "Draft", suppressContentEditableWarning: true }, "Keep this draft"),
      onUploadFile,
    })))
    const editable = view.getByRole("textbox", { name: "Draft" })
    const text = editable.firstChild!
    editable.focus()
    const selection = window.getSelection()!
    selection.setBaseAndExtent(text, 6, text, 6)
    const expectCaret = () => {
      expect(editable).toHaveFocus()
      expect(selection.anchorNode).toBe(text)
      expect(selection.focusNode).toBe(text)
      expect(selection.anchorOffset).toBe(6)
      expect(selection.focusOffset).toBe(6)
      expect(selection.isCollapsed).toBe(true)
      expect(editable).toHaveTextContent("Keep this draft")
    }
    const attach = view.getByRole("button", { name: "Add file" })
    await user.pointer({ keys: `[${key}>]`, target: attach })
    expectCaret()
    expect(onUploadFile).not.toHaveBeenCalled()
    await user.pointer({ keys: `[/${key}]`, target: attach })
    expectCaret()
    expect(onUploadFile).toHaveBeenCalledOnce()
  })

  it.each([
    { input: "standalone mouse", touch: false },
    { input: "touch compatibility mouse", touch: true },
  ])("cancels $input focus transfer while retaining the middle caret and one click", ({ touch }) => {
    const onUploadFile = vi.fn()
    const view = render(createElement(ComposerView, baseProps({
      editor: { isFocused: true } as Editor,
      editorContent: createElement("div", { contentEditable: true, role: "textbox", "aria-label": "Draft", suppressContentEditableWarning: true }, "alpha beta gamma"),
      onUploadFile,
    })))
    const editable = view.getByRole("textbox", { name: "Draft" })
    editable.focus()
    const text = editable.firstChild!
    const selection = window.getSelection()!
    selection.setBaseAndExtent(text, 6, text, 6)
    const attach = view.getByRole("button", { name: "Add file" })
    const expectCaret = () => {
      expect(editable).toHaveFocus()
      expect(selection.anchorNode).toBe(text)
      expect(selection.focusNode).toBe(text)
      expect(selection.anchorOffset).toBe(6)
      expect(selection.focusOffset).toBe(6)
      expect(selection.isCollapsed).toBe(true)
      expect(editable).toHaveTextContent("alpha beta gamma")
    }
    if (touch) {
      const press = new PointerEvent("pointerdown", { pointerType: "touch", isPrimary: true, button: 0, bubbles: true, cancelable: true })
      expect(fireEvent(attach, press)).toBe(false)
      expect(press.defaultPrevented).toBe(true)
      fireEvent.pointerUp(attach, { pointerType: "touch", isPrimary: true, button: 0 })
      expectCaret()
    }
    for (let press = 0; press < 2; press++) {
      const mouseDown = new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true })
      expect(mouseDown.defaultPrevented).toBe(false)
      expect(fireEvent(attach, mouseDown)).toBe(false)
      expect(mouseDown.defaultPrevented).toBe(true)
      expectCaret()
      expect(onUploadFile).not.toHaveBeenCalled()
    }
    fireEvent.mouseUp(attach, { button: 0 })
    fireEvent.click(attach)
    expect(onUploadFile).toHaveBeenCalledOnce()
    expectCaret()
  })

  it("cancels a primary pen press while retaining the caret and click activation", () => {
    const onUploadFile = vi.fn()
    const view = render(createElement(ComposerView, baseProps({
      editor: { isFocused: true } as Editor,
      editorContent: createElement("div", { contentEditable: true, role: "textbox", "aria-label": "Draft", suppressContentEditableWarning: true }, "Pen draft"),
      onUploadFile,
    })))
    const editable = view.getByRole("textbox", { name: "Draft" })
    editable.focus()
    const text = editable.firstChild!
    const selection = window.getSelection()!
    selection.setBaseAndExtent(text, 4, text, 4)
    const attach = view.getByRole("button", { name: "Add file" })
    const press = new PointerEvent("pointerdown", { pointerType: "pen", isPrimary: true, button: 0, bubbles: true, cancelable: true })
    expect(fireEvent(attach, press)).toBe(false)
    expect(press.defaultPrevented).toBe(true)
    expect(onUploadFile).not.toHaveBeenCalled()
    fireEvent.pointerUp(attach, { pointerType: "pen", isPrimary: true, button: 0 })
    fireEvent.click(attach)
    expect(onUploadFile).toHaveBeenCalledOnce()
    expect(editable).toHaveFocus()
    expect(selection.anchorNode).toBe(text)
    expect(selection.anchorOffset).toBe(4)
    expect(selection.focusOffset).toBe(4)
    expect(selection.isCollapsed).toBe(true)
  })

  it.each([false, null])("does not focus an unfocused editor when its focus state is %s", async (focused) => {
    const user = setupUser()
    const onUploadFile = vi.fn()
    const view = render(createElement(ComposerView, baseProps({
      editor: focused === null ? null : { isFocused: focused } as Editor,
      editorContent: createElement("div", { contentEditable: true, role: "textbox", "aria-label": "Draft", suppressContentEditableWarning: true }, "Unfocused draft"),
      onUploadFile,
    })))
    const attach = view.getByRole("button", { name: "Add file" })
    const mouseDown = new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true })
    expect(mouseDown.defaultPrevented).toBe(false)
    expect(fireEvent(attach, mouseDown)).toBe(true)
    expect(mouseDown.defaultPrevented).toBe(false)
    expect(onUploadFile).not.toHaveBeenCalled()
    await user.click(attach)
    expect(attach).toHaveFocus()
    expect(view.getByRole("textbox", { name: "Draft" })).not.toHaveFocus()
    expect(onUploadFile).toHaveBeenCalledOnce()
  })

  it("retains Tab, Enter and Space activation of Add file", async () => {
    const user = setupUser()
    const onUploadFile = vi.fn()
    const view = render(createElement(ComposerView, baseProps({
      editor: { isFocused: true } as Editor,
      editorContent: createElement("div", { contentEditable: true, role: "textbox", "aria-label": "Draft", suppressContentEditableWarning: true }, "Keyboard draft"),
      onUploadFile,
    })))
    view.getByRole("textbox", { name: "Draft" }).focus()
    await user.tab()
    const attach = view.getByRole("button", { name: "Add file" })
    expect(attach).toHaveFocus()
    await user.keyboard("{Enter}")
    expect(onUploadFile).toHaveBeenCalledTimes(1)
    await user.keyboard(" ")
    expect(onUploadFile).toHaveBeenCalledTimes(2)
  })

  it.each([
    { isPrimary: false, button: 0, pointerType: "touch" },
    { isPrimary: true, button: 2, pointerType: "mouse" },
  ])("leaves non-activation pointer defaults unchanged for %o", async (pointer) => {
    const onUploadFile = vi.fn()
    const view = render(createElement(ComposerView, baseProps({ editor: { isFocused: true } as Editor, onUploadFile })))
    const attach = view.getByRole("button", { name: "Add file" })
    expect(fireEvent.pointerDown(attach, { ...pointer, bubbles: true, cancelable: true })).toBe(true)
    expect(onUploadFile).not.toHaveBeenCalled()
  })

  it.each([1, 2])("leaves mouse button %s defaults unchanged", (button) => {
    const onUploadFile = vi.fn()
    const view = render(createElement(ComposerView, baseProps({ editor: { isFocused: true } as Editor, onUploadFile })))
    const attach = view.getByRole("button", { name: "Add file" })
    const mouseDown = new MouseEvent("mousedown", { button, bubbles: true, cancelable: true })
    expect(mouseDown.defaultPrevented).toBe(false)
    expect(fireEvent(attach, mouseDown)).toBe(true)
    expect(mouseDown.defaultPrevented).toBe(false)
    expect(onUploadFile).not.toHaveBeenCalled()
  })

  it.each([
    { pointer: "mouse", key: "MouseLeft" },
    { pointer: "touch", key: "TouchA" },
  ])("preserves the focused editor and caret through a primary $pointer Send press and disabled transition", async ({ key }) => {
    const user = setupUser()
    const onSend = vi.fn()
    const onBlur = vi.fn()
    const renderView = (sendDisabled: boolean) => createElement(ComposerView, baseProps({
      editor: { isFocused: true } as Editor,
      editorContent: createElement("div", {
        contentEditable: true,
        role: "textbox",
        "aria-label": "Draft",
        suppressContentEditableWarning: true,
        onBlur,
      }, sendDisabled ? "" : "Send this draft"),
      showSend: true,
      sendDisabled,
      onSend,
    }))
    const view = render(renderView(false))
    const editable = view.getByRole("textbox", { name: "Draft" })
    editable.focus()
    const send = view.getByRole("button", { name: "Send message" })
    await user.pointer({ keys: `[${key}>]`, target: send })
    expect(editable).toHaveFocus()
    expect(onSend).not.toHaveBeenCalled()
    await user.pointer({ keys: `[/${key}]`, target: send })
    expect(editable).toHaveFocus()
    expect(onSend).toHaveBeenCalledOnce()
    // Disabling Send during/after submit must not drop editor focus.
    view.rerender(renderView(true))
    expect(send).toBeDisabled()
    expect(editable).toHaveFocus()
    expect(onBlur).not.toHaveBeenCalled()
  })

  it.each([
    { input: "standalone mouse", touch: false },
    { input: "touch compatibility mouse", touch: true },
  ])("cancels $input focus transfer on Send while retaining click activation", ({ touch }) => {
    const onSend = vi.fn()
    const onBlur = vi.fn()
    const view = render(createElement(ComposerView, baseProps({
      editor: { isFocused: true } as Editor,
      editorContent: createElement("div", {
        contentEditable: true,
        role: "textbox",
        "aria-label": "Draft",
        suppressContentEditableWarning: true,
        onBlur,
      }, "Quick reply"),
      showSend: true,
      sendDisabled: false,
      onSend,
    })))
    const editable = view.getByRole("textbox", { name: "Draft" })
    editable.focus()
    const send = view.getByRole("button", { name: "Send message" })
    if (touch) {
      const press = new PointerEvent("pointerdown", { pointerType: "touch", isPrimary: true, button: 0, bubbles: true, cancelable: true })
      expect(fireEvent(send, press)).toBe(false)
      expect(press.defaultPrevented).toBe(true)
      fireEvent.pointerUp(send, { pointerType: "touch", isPrimary: true, button: 0 })
      expect(editable).toHaveFocus()
    }
    const mouseDown = new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true })
    expect(fireEvent(send, mouseDown)).toBe(false)
    expect(mouseDown.defaultPrevented).toBe(true)
    expect(editable).toHaveFocus()
    expect(onSend).not.toHaveBeenCalled()
    fireEvent.mouseUp(send, { button: 0 })
    fireEvent.click(send)
    expect(onSend).toHaveBeenCalledOnce()
    expect(editable).toHaveFocus()
    expect(onBlur).not.toHaveBeenCalled()
  })

  it.each([false, null])("does not focus an unfocused editor when tapping Send with focus state %s", async (focused) => {
    const user = setupUser()
    const onSend = vi.fn()
    const view = render(createElement(ComposerView, baseProps({
      editor: focused === null ? null : { isFocused: focused } as Editor,
      editorContent: createElement("div", { contentEditable: true, role: "textbox", "aria-label": "Draft", suppressContentEditableWarning: true }, "Unfocused draft"),
      showSend: true,
      sendDisabled: false,
      onSend,
    })))
    const send = view.getByRole("button", { name: "Send message" })
    const mouseDown = new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true })
    expect(fireEvent(send, mouseDown)).toBe(true)
    expect(mouseDown.defaultPrevented).toBe(false)
    await user.click(send)
    expect(send).toHaveFocus()
    expect(view.getByRole("textbox", { name: "Draft" })).not.toHaveFocus()
    expect(onSend).toHaveBeenCalledOnce()
  })

  it("retains Tab, Enter and Space activation of Send and leaves non-primary Send presses unchanged", async () => {
    const user = setupUser()
    const onSend = vi.fn()
    const view = render(createElement(ComposerView, baseProps({
      editor: { isFocused: true } as Editor,
      editorContent: createElement("div", { contentEditable: true, role: "textbox", "aria-label": "Draft", suppressContentEditableWarning: true }, "Keyboard draft"),
      hideAttach: true,
      showSend: true,
      sendDisabled: false,
      onSend,
    })))
    const send = view.getByRole("button", { name: "Send message" })
    expect(fireEvent.pointerDown(send, { isPrimary: false, button: 0, pointerType: "touch", bubbles: true, cancelable: true })).toBe(true)
    expect(fireEvent.pointerDown(send, { isPrimary: true, button: 2, pointerType: "mouse", bubbles: true, cancelable: true })).toBe(true)
    expect(fireEvent(send, new MouseEvent("mousedown", { button: 2, bubbles: true, cancelable: true }))).toBe(true)
    expect(onSend).not.toHaveBeenCalled()

    view.getByRole("textbox", { name: "Draft" }).focus()
    await user.tab()
    expect(send).toHaveFocus()
    await user.keyboard("{Enter}")
    expect(onSend).toHaveBeenCalledTimes(1)
    await user.keyboard(" ")
    expect(onSend).toHaveBeenCalledTimes(2)
  })

  it("leaves Send with preserveFocusOnSend=false and outside controls free to take focus", async () => {
    const user = setupUser()
    const onSend = vi.fn()
    const onUploadFile = vi.fn()
    const view = render(createElement("div", null,
      createElement(ComposerView, baseProps({
        editor: { isFocused: true } as Editor,
        editorContent: createElement("div", { contentEditable: true, role: "textbox", "aria-label": "Draft", suppressContentEditableWarning: true }, "Send this draft"),
        showSend: true,
        preserveFocusOnSend: false,
        sendDisabled: false,
        onSend,
        onUploadFile,
      })),
      createElement("button", null, "Outside"),
    ))
    const editable = view.getByRole("textbox", { name: "Draft" })
    editable.focus()
    const send = view.getByRole("button", { name: "Send message" })
    await user.click(send)
    expect(send).toHaveFocus()
    expect(onSend).toHaveBeenCalledOnce()
    editable.focus()
    const outside = view.getByRole("button", { name: "Outside" })
    await user.click(outside)
    expect(outside).toHaveFocus()
    expect(onUploadFile).not.toHaveBeenCalled()
  })

  it("shows preparation feedback without replacing the editor and keeps removal available", () => {
    const file = new File(["image"], "preparing.png", { type: "image/png" })
    const removePendingFile = vi.fn()
    const pending = { draftId: "draft", file, preparing: true, thumbnailUrl: null, thumbnailBlob: null }
    const view = render(createElement(ComposerView, baseProps({ pendingFiles: [pending], removePendingFile })))
    const editor = view.getByTestId(tid.composerInput)
    expect(view.getByRole("status").textContent).toBe("Preparing…")
    expect(view.getByRole("status")).toHaveClass("sr-only")
    expect(view.container.querySelector('[data-slot="composer-pending-spinner"]')).toHaveClass("animate-spin", "motion-reduce:animate-none")
    expect(view.getByText(file.name).parentElement).toHaveAttribute("aria-busy", "true")
    fireEvent.click(view.getByRole("button", { name: "Remove file" }))
    expect(removePendingFile).toHaveBeenCalledExactlyOnceWith(0)
    view.rerender(createElement(ComposerView, baseProps({ pendingFiles: [{ ...pending, preparing: false }] })))
    expect(view.queryByRole("status")).toBeNull()
    expect(view.container.querySelector('[data-slot="composer-pending-spinner"]')).toBeNull()
    expect(view.getByTestId(tid.composerInput)).toBe(editor)
  })

  it("keeps a failed selection visible with an actionable error and removal", () => {
    const file = new File(["image"], "broken.png", { type: "image/png" })
    const removePendingFile = vi.fn()
    const view = render(createElement(ComposerView, baseProps({
      pendingFiles: [{ file, preparationFailed: true, thumbnailUrl: null, thumbnailBlob: null }],
      removePendingFile,
    })))
    expect(view.getByText(file.name)).toBeVisible()
    expect(view.getByRole("alert").textContent).toBe("Couldn’t attach this file. Remove it and add it again.")
    expect(view.queryByRole("status")).toBeNull()
    fireEvent.click(view.getByRole("button", { name: "Remove file" }))
    expect(removePendingFile).toHaveBeenCalledExactlyOnceWith(0)
  })

  it.each([false, true])("keeps the composer free of native keyboard controls and reservations (forum=%s)", async (isForumThreadBody) => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "webkit")
    const tauriDescriptor = Object.getOwnPropertyDescriptor(window, "__TAURI__")
    Object.defineProperty(window, "__TAURI__", { configurable: true, value: {} })
    let bottomInset = 0
    const postMessage = vi.fn(async () => ({ bottomInset, viewportWidth: window.innerWidth }))
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { alookKeyboard: { postMessage } } } })
    try {
      const props = baseProps({
        isForumThreadBody,
        showSend: true, sendDisabled: false, onCancelReply: vi.fn(), replyingTo: { authorName: "Alice", text: "Original reply" },
        pendingFiles: [{ file: new File(["image"], "draft.png", { type: "image/png" }), thumbnailUrl: null, thumbnailBlob: null }],
        editorContent: createElement("div", { contentEditable: true, suppressContentEditableWarning: true }, "Unsent draft"),
      })
      const view = render(createElement(ComposerView, props))
      const input = view.getByTestId(tid.composerInput)
      const editor = input.firstElementChild
      const send = view.getByTestId(tid.composerSend)
      const originalClass = input.className
      for (const inset of [300, 0, 320]) {
        bottomInset = inset
        await act(async () => window.dispatchEvent(new Event("alook:keyboard-change")))
        expect(view.queryByRole("button", { name: "Hide keyboard" })).toBeNull()
        expect(input.className).toBe(originalClass)
      }
      expect(postMessage).not.toHaveBeenCalled()
      expect(props.onSend).not.toHaveBeenCalled()
      expect(props.onCancelReply).not.toHaveBeenCalled()
      expect(props.removePendingFile).not.toHaveBeenCalled()
      expect(view.getByTestId(tid.composerInput)).toBe(input)
      expect(input.firstElementChild).toBe(editor)
      expect(input.textContent).toBe("Unsent draft")
      expect(view.getByText("draft.png")).toBeVisible()
      expect(view.getByTestId(tid.composerSend)).toBe(send)
      fireEvent.click(send)
      expect(props.onSend).toHaveBeenCalledOnce()
    } finally {
      if (descriptor) Object.defineProperty(window, "webkit", descriptor)
      else Reflect.deleteProperty(window, "webkit")
      if (tauriDescriptor) Object.defineProperty(window, "__TAURI__", tauriDescriptor)
      else Reflect.deleteProperty(window, "__TAURI__")
    }
  })
  it("replaces only editor content for a preview and restores the native editor by default", () => {
    const onSend = vi.fn()
    const props = baseProps({ showSend: true, sendDisabled: false, onSend })
    const view = render(createElement(ComposerView, props))
    expect(view.container.querySelector("[data-editor-content]")).not.toBeNull()
    const input = view.getByTestId(tid.composerInput)
    const send = view.getByTestId(tid.composerSend)
    view.rerender(createElement(ComposerView, {
      ...props,
      editorContent: createElement("p", { "data-preview-draft": "" }, "@Milo Review this plan"),
    }))
    expect(view.container.querySelector("[data-editor-content]")).toBeNull()
    expect(view.getByTestId(tid.composerInput)).toBe(input)
    expect(input.textContent).toBe("@Milo Review this plan")
    expect(view.getByTestId(tid.composerSend)).toBe(send)
    expect(view.getByTestId(tid.composerAttach)).not.toBeNull()
    fireEvent.click(send)
    expect(onSend).toHaveBeenCalledOnce()
    view.rerender(createElement(ComposerView, props))
    expect(view.container.querySelector("[data-preview-draft]")).toBeNull()
    expect(input.querySelector("[data-editor-content]")).not.toBeNull()
  })

  it.each([
    { name: "native iPhone", native: true, ua: "iPhone", compact: true },
    { name: "native Android", native: true, ua: "Android", compact: true },
    { name: "mobile browser", native: false, ua: "iPhone", compact: false },
    { name: "desktop Tauri", native: true, ua: "Macintosh", compact: false },
  ])("keeps ordinary/live/loading padding aligned on $name", ({ native, ua, compact }) => {
    const bridge = Object.getOwnPropertyDescriptor(window, "__TAURI__")
    const userAgent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(ua)
    if (native) Object.defineProperty(window, "__TAURI__", { configurable: true, value: {} })
    else Reflect.deleteProperty(window, "__TAURI__")
    try {
      const view = render(createElement("div", null,
        createElement(ComposerView, baseProps()),
        createElement(ComposerSkeleton),
        createElement(ComposerView, baseProps({ isForumThreadBody: true })),
      ))
      const wrappers = Array.from(view.container.firstElementChild!.children) as HTMLElement[]
      expect(wrappers.map(element => element.style.paddingBottom)).toEqual([
        compact ? "0.25rem" : "", compact ? "0.25rem" : "", "",
      ])
    } finally {
      userAgent.mockRestore()
      if (bridge) Object.defineProperty(window, "__TAURI__", bridge)
      else Reflect.deleteProperty(window, "__TAURI__")
    }
  })

  it("scopes single-line placeholder containment to the chat placeholder overlay without mutating ProseMirror paragraphs", () => {
    const css = resolvedRawInput0
    const globalRule = css.match(
      /\.tiptap p\.is-editor-empty:first-child::before\s*\{([^}]*)\}/,
    )?.[1]
    const overlayRule = css.match(
      /\.chat-placeholder-overlay\s*\{([^}]*)\}/,
    )?.[1]
    const overlayBeforeRule = css.match(
      /\.chat-placeholder-overlay\[data-placeholder\]::before\s*\{([^}]*)\}/,
    )?.[1]
    const overlayHiddenRule = css.match(
      /\.chat-placeholder-overlay\[data-visible="false"\]\s*\{([^}]*)\}/,
    )?.[1]
    expect(globalRule).toBeDefined()
    expect(globalRule).not.toContain("text-overflow")
    expect(globalRule).not.toContain("white-space")
    expect(css).not.toMatch(/\.chat-composer \.tiptap p\.is-editor-empty:first-child/)
    expect(overlayRule).toContain("position: absolute")
    expect(overlayRule).toContain("pointer-events: none")
    expect(overlayRule).toContain("overflow: hidden")
    expect(overlayRule).toContain("text-overflow: ellipsis")
    expect(overlayRule).toContain("white-space: nowrap")
    expect(overlayBeforeRule).toContain("content: attr(data-placeholder)")
    expect(overlayHiddenRule).toContain("opacity: 0")
    expect(overlayHiddenRule).toContain("visibility: hidden")
  })

  it("keeps the non-interactive empty sibling placeholder overlay mounted and toggles visibility via data-visible without polluting composerInput textContent", () => {
    const view = render(createElement(ComposerView, baseProps({
      placeholder: "Message /general",
      showPlaceholder: true,
    })))
    const composerInput = view.getByTestId(tid.composerInput)
    const overlay = view.container.querySelector('[data-slot="composer-placeholder"]')
    expect(overlay).not.toBeNull()
    expect(overlay).toHaveAttribute("aria-hidden", "true")
    expect(overlay).toHaveAttribute("data-placeholder", "Message /general")
    expect(overlay).toHaveAttribute("data-visible", "true")
    expect(overlay).toHaveClass("chat-placeholder-overlay")
    expect(overlay?.textContent).toBe("")
    expect(composerInput.textContent).toBe("")
    expect(overlay?.closest("[data-editor-content]")).toBeNull()

    view.rerender(createElement(ComposerView, baseProps({
      placeholder: "Message /design-review",
      showPlaceholder: true,
    })))
    expect(view.container.querySelector('[data-slot="composer-placeholder"]')).toBe(overlay)
    expect(overlay).toHaveAttribute("data-placeholder", "Message /design-review")
    expect(overlay).toHaveAttribute("data-visible", "true")
    expect(composerInput.textContent).toBe("")

    view.rerender(createElement(ComposerView, baseProps({
      placeholder: "Message /design-review",
      showPlaceholder: false,
    })))
    expect(view.container.querySelector('[data-slot="composer-placeholder"]')).toBe(overlay)
    expect(overlay).toHaveAttribute("data-visible", "false")
    expect(composerInput.textContent).toBe("")

    view.rerender(createElement(ComposerView, baseProps({
      placeholder: "Message /design-review",
      showPlaceholder: true,
      editorContent: createElement("p", null, "Preview draft"),
    })))
    expect(view.container.querySelector('[data-slot="composer-placeholder"]')).toBeNull()
  })

  it("keeps popup, reply, pending attachment, drag, editor, and control order", async () => {
    const removePendingFile = vi.fn()
    const onCancelReply = vi.fn()
    const onFileSelect = vi.fn()
    const onDragEnter = vi.fn()
    const onDragLeave = vi.fn()
    const onDragOver = vi.fn()
    const onDrop = vi.fn()
    const mentionPopup: ComposerViewProps["mentionPopup"] = {
      ...EMPTY_MENTION_STATE,
      items: [{ kind: "everyone" as const, id: "everyone", label: "everyone" }],
    }
    const channelRefPopup = {
      ...EMPTY_CHANNEL_REF_STATE,
      items: [
        {
          id: "channel-1",
          name: "general",
          serverId: "server-1",
          serverName: "One",
          serverDiscriminator: "0001",
        },
      ],
    }
    const channelRefPresentation = { status: "ready" as const }
    const image = new File(["image"], "photo.png", { type: "image/png" })
    const textFile = new File(["text"], "notes.txt", { type: "text/plain" })
    const pendingFiles = [
      { file: image, thumbnailUrl: "blob:image", width: 640, height: 480 },
      { file: textFile, thumbnailUrl: null, thumbnailBlob: null },
    ] as PendingFile[]
    const renderer = render(createElement(
      ComposerView,
      baseProps({
        replyingTo: { authorName: "Ada", text: "First target" },
        onCancelReply,
        pendingFiles,
        removePendingFile,
        dragging: true,
        onFileSelect,
        onDragEnter,
        onDragLeave,
        onDragOver,
        onDrop,
        mentionPopup,
        channelRefPopup,
        channelRefPresentation,
      }),
    ))

    const topTypes = [...renderer.container.firstElementChild!.children]
      .map((child) => child.hasAttribute("data-mention-popup")
        ? "mention-popup"
        : child.hasAttribute("data-channel-popup") ? "channel-popup" : child.tagName)
    expect(topTypes.slice(0, 2)).toEqual(["mention-popup", "channel-popup"])
    expect(mocks.mentionProps.mock.calls.at(-1)?.[0].state).toBe(mentionPopup)
    expect(mocks.channelProps.mock.calls.at(-1)?.[0].state).toBe(channelRefPopup)
    expect(mocks.channelProps.mock.calls.at(-1)?.[0].presentation).toBe(channelRefPresentation)
    const renderedText = renderer.container.textContent ?? ""
    expect(renderedText).toContain("Replying to")
    expect(renderedText).toContain("Ada")
    expect(renderedText).toContain("First target")
    expect(renderedText).toContain("photo.png")
    expect(renderedText).toContain("notes.txt")
    expect(renderedText).toContain("Drop files here")
    expect(renderer.container.querySelectorAll("[data-image-icon]")).toHaveLength(0)
    expect(renderer.container.querySelectorAll("[data-file-icon]")).toHaveLength(1)
    const thumbs = renderer.container.querySelectorAll<HTMLImageElement>('img[data-slot="composer-pending-thumbnail"]')
    expect(thumbs).toHaveLength(1)
    expect(thumbs[0]).toHaveAttribute("src", "blob:image")
    expect(thumbs[0]).toHaveClass("size-5", "rounded-xs", "object-cover", "shrink-0")

    const hostRoot = renderer.container.firstElementChild!
    fireEvent.dragEnter(hostRoot)
    fireEvent.dragLeave(hostRoot)
    fireEvent.dragOver(hostRoot)
    fireEvent.drop(hostRoot)
    expect(onDragEnter).toHaveBeenCalledOnce()
    expect(onDragLeave).toHaveBeenCalledOnce()
    expect(onDragOver).toHaveBeenCalledOnce()
    expect(onDrop).toHaveBeenCalledOnce()

    fireEvent.click(renderer.container.querySelector('[aria-label="Cancel reply"]')!)
    expect(onCancelReply).toHaveBeenCalledOnce()

    const removeButtons = renderer.container.querySelectorAll('[aria-label="Remove file"]')
    fireEvent.click(removeButtons[1]!)
    expect(removePendingFile).toHaveBeenCalledWith(1)
    const input = renderer.container.querySelector<HTMLInputElement>('input[type="file"]')!
    expect(input.multiple).toBe(true)
    expect(input.className).toBe("hidden")
    fireEvent.change(input)
    expect(onFileSelect).toHaveBeenCalledOnce()
    expect(
      renderer.container.querySelector(`[data-testid="${tid.composerAttach}"]`)
        ?.getAttribute("aria-label"),
    ).toBe("Add file")
    for (const label of ["Cancel reply", "Remove file", "Add file"]) {
      expect(
        renderer.container.querySelectorAll(`button[aria-label="${label}"]`).length,
        label,
      ).toBeGreaterThan(0)
    }
    expect(renderer.container.querySelectorAll("dropdown-menu")).toHaveLength(0)
    expect(renderer.container.querySelector('button[aria-label="Emoji picker"]')).toBeNull()
  })

  it("opens the file picker directly and honors forum/hide flags", async () => {
    const onUploadFile = vi.fn()
    const renderer = render(createElement(
      ComposerView,
      baseProps({ onUploadFile }),
    ))
    fireEvent.click(renderer.container.querySelector(
      `[data-testid="${tid.composerAttach}"]`,
    )!)
    expect(onUploadFile).toHaveBeenCalledOnce()

    renderer.rerender(createElement(
      ComposerView,
      baseProps({
        isForumThreadBody: true,
        hideAttach: true,
      }),
    ))
    expect(renderer.container.querySelectorAll("dropdown-menu")).toHaveLength(0)
    expect(renderer.container.querySelector(`[data-testid="${tid.composerAttach}"]`)).toBeNull()
  })

  it("shows the exact same-author reply target as one semantic, whole-row-truncated line", async () => {
    const first = {
      authorName: "Ada",
      text: "First target with docs " + "x".repeat(320),
    }
    const second = {
      authorName: "Ada",
      text: "Second target",
    }
    const renderer = render(
      createElement(ComposerView, baseProps({ replyingTo: first })),
    )

    let preview = renderer.container.querySelector('[data-slot="composer-reply-preview"]')!
    expect(preview.textContent).toBe(
      "Replying to Ada · First target with docs " + "x".repeat(320),
    )

    renderer.rerender(
      createElement(ComposerView, baseProps({ replyingTo: second })),
    )
    preview = renderer.container.querySelector('[data-slot="composer-reply-preview"]')!
    expect(preview.textContent).toBe("Replying to Ada · Second target")
  })

  it("renders only the send control on the right for touch chat", async () => {
    const onSend = vi.fn()
    const renderer = render(createElement(
      ComposerView,
      baseProps({ showSend: true, sendDisabled: true, onSend }),
    ))
    expect(renderer.container.querySelector('button[aria-label="Emoji picker"]')).toBeNull()
    const send = renderer.container.querySelector<HTMLButtonElement>(
      `[data-testid="${tid.composerSend}"]`,
    )!
    expect(send.type).toBe("button")
    expect(send.getAttribute("aria-label")).toBe("Send message")
    expect(send.disabled).toBe(true)
    expect(send.dataset.slot).toBe("button")
    expect(send.dataset.variant).toBe("default")
    const icon = send.querySelector("svg")!
    expect(icon.getAttribute("aria-hidden")).toBe("true")
    expect(icon.querySelectorAll("path")).toHaveLength(1)
    expect(
      [...renderer.container.querySelectorAll("button")]
        .map((node) => node.getAttribute("aria-label"))
        .filter(Boolean),
    ).toEqual(["Add file", "Send message"])

    renderer.rerender(createElement(
      ComposerView,
      baseProps({ showSend: true, sendDisabled: false, memesTriggerVisible: true, onSelectMeme: vi.fn(), onSend }),
    ))
    expect(renderer.container.querySelector(`[data-testid="${tid.composerMemesTrigger}"]`)).not.toBeNull()
    const activeSend = renderer.container.querySelector<HTMLButtonElement>(
      `[data-testid="${tid.composerSend}"]`,
    )!
    expect(activeSend.disabled).toBe(false)
    fireEvent.click(activeSend)
    expect(onSend).toHaveBeenCalledOnce()

    renderer.rerender(createElement(ComposerView, baseProps()))
    expect(renderer.container.querySelectorAll(`[data-testid="${tid.composerSend}"]`))
      .toHaveLength(0)
  })

  it("toggles data-send-active on the Sticker trigger in lockstep with sendDisabled", () => {
    const onSelectMeme = vi.fn()
    const view = render(createElement(
      ComposerView,
      baseProps({ showSend: true, sendDisabled: true, memesTriggerVisible: true, onSelectMeme }),
    ))
    const memesTrigger = view.getByTestId(tid.composerMemesTrigger)
    expect(memesTrigger).toHaveClass("community-composer-memes", "right-12", "sm:right-11")
    expect(memesTrigger).not.toHaveAttribute("data-send-active")

    view.rerender(createElement(
      ComposerView,
      baseProps({ showSend: true, sendDisabled: false, memesTriggerVisible: true, onSelectMeme }),
    ))
    expect(view.getByTestId(tid.composerMemesTrigger)).toHaveAttribute("data-send-active", "true")

    view.rerender(createElement(
      ComposerView,
      baseProps({ showSend: true, sendDisabled: true, memesTriggerVisible: true, onSelectMeme }),
    ))
    expect(view.getByTestId(tid.composerMemesTrigger)).not.toHaveAttribute("data-send-active")
  })

  it("wires GPU-only Base UI open/close motion attributes and reduced-motion CSS rules on the Memes popover", async () => {
    const view = render(createElement(
      ComposerView,
      baseProps({ showSend: true, sendDisabled: true, memesTriggerVisible: true, onSelectMeme: vi.fn() }),
    ))
    fireEvent.click(view.getByTestId(tid.composerMemesTrigger))
    const popup = await waitFor(() => {
      const node = document.querySelector<HTMLElement>('[data-slot="popover-content"][data-alook-memes-popover]')
      if (!node) throw new Error("waiting for memes popover")
      return node
    })
    expect(popup).toHaveAttribute("data-alook-popup-motion", "")
    expect(popup).toHaveAttribute("data-alook-memes-popover", "")
    expect(resolvedRawInput0).toContain("[data-alook-popup-motion][data-alook-memes-popover][data-starting-style]")
    expect(resolvedRawInput0).toContain("[data-alook-popup-motion][data-alook-memes-popover][data-ending-style]")
    expect(resolvedRawInput0).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\[data-alook-popup-motion\]\[data-alook-memes-popover\]/)
  })

  it("renders the three skeleton placeholders inside ComposerSkeleton", async () => {
    const renderer = render(createElement(ComposerSkeleton))
    const skeletons = renderer.container.querySelectorAll("[data-skeleton]")
    expect(skeletons).toHaveLength(3)
    expect(renderer.container.firstElementChild?.tagName).toBe("DIV")
  })

  it.each([
    ["long English draft", "overflow".repeat(12) + "edge"],
    ["long CJK draft", "界".repeat(100)],
  ])("keeps composer controls enabled and clickable with %s and hides chat actions in forum mode", (_label, longDraft) => {
    const onUploadFile = vi.fn()
    const onSend = vi.fn()
    const draftContent = createElement("div", { contentEditable: true, role: "textbox", "aria-label": "Draft", suppressContentEditableWarning: true }, longDraft)
    const view = render(createElement(ComposerView, baseProps({
      editorContent: draftContent,
      onUploadFile,
    })))
    const attach = view.getByTestId(tid.composerAttach)
    expect(attach).toBeEnabled()
    expect(view.getByRole("textbox", { name: "Draft" })).toHaveTextContent(longDraft)

    fireEvent.click(attach)
    expect(onUploadFile).toHaveBeenCalledOnce()

    view.rerender(createElement(ComposerView, baseProps({
      editorContent: draftContent,
      showSend: true,
      sendDisabled: false,
      onUploadFile,
      onSend,
    })))
    const send = view.getByTestId(tid.composerSend)
    expect(send).toBeEnabled()
    fireEvent.click(send)
    expect(onSend).toHaveBeenCalledOnce()

    view.rerender(createElement(ComposerView, baseProps({
      isForumThreadBody: true,
      hideAttach: true,
      editorContent: draftContent,
    })))
    expect(view.queryByTestId(tid.composerAttach)).toBeNull()
    expect(view.queryByTestId(tid.composerMemesTrigger)).toBeNull()
    expect(view.getByRole("textbox", { name: "Draft" })).toHaveTextContent(longDraft)
  })

  it("renders rounded image thumbnails with icon fallbacks for preparing, null, error, and non-image chips", () => {
    const readyImage = new File(["img"], "ready.png", { type: "image/png" })
    const preparingImage = new File(["img"], "loading.png", { type: "image/png" })
    const missingThumbImage = new File(["img"], "missing.png", { type: "image/png" })
    const docFile = new File(["pdf"], "notes.pdf", { type: "application/pdf" })

    const view = render(createElement(ComposerView, baseProps({
      pendingFiles: [
        { draftId: "d1", file: readyImage, thumbnailUrl: "blob:ready", thumbnailBlob: null, width: 800, height: 600 },
        { draftId: "d2", file: preparingImage, thumbnailUrl: "blob:loading", thumbnailBlob: null, preparing: true },
        { draftId: "d3", file: missingThumbImage, thumbnailUrl: null, thumbnailBlob: null },
        { draftId: "d4", file: docFile, thumbnailUrl: null, thumbnailBlob: null },
      ],
    })))

    const thumbs = view.container.querySelectorAll<HTMLImageElement>('img[data-slot="composer-pending-thumbnail"]')
    expect(thumbs).toHaveLength(1)
    expect(thumbs[0]).toHaveAttribute("src", "blob:ready")
    expect(thumbs[0]).toHaveClass("size-5", "rounded-xs", "object-cover", "shrink-0")
    expect(view.container.querySelectorAll("[data-loader-circle-icon]")).toHaveLength(1)
    expect(view.container.querySelectorAll("[data-image-icon]")).toHaveLength(1)
    expect(view.container.querySelectorAll("[data-file-icon]")).toHaveLength(1)

    // Failing thumbnail falls back cleanly to ImageIcon
    fireEvent.error(thumbs[0]!)
    expect(view.container.querySelectorAll('img[data-slot="composer-pending-thumbnail"]')).toHaveLength(0)
    expect(view.container.querySelectorAll("[data-loader-circle-icon]")).toHaveLength(1)
    expect(view.container.querySelectorAll("[data-image-icon]")).toHaveLength(2)
    expect(view.container.querySelectorAll("[data-file-icon]")).toHaveLength(1)
  })

  it("opens a fixed 192px square object-contain hover preview popover on desktop hoverCapable only", async () => {
    let restoreMatchMedia: (() => void) | undefined
    const stubHover = (hoverCapable: boolean) => {
      restoreMatchMedia?.()
      restoreMatchMedia = installMatchMediaMock((query) =>
        query.includes("hover: hover") ? hoverCapable : false,
      )
    }

    const image = new File(["img"], "poster.webp", { type: "image/webp" })
    const docFile = new File(["pdf"], "spec.pdf", { type: "application/pdf" })
    const pendingFiles: PendingFile[] = [
      { draftId: "img-1", file: image, thumbnailUrl: "blob:poster", thumbnailBlob: null, width: 1200, height: 900 },
      { draftId: "doc-1", file: docFile, thumbnailUrl: null, thumbnailBlob: null },
    ]

    try {
      // Desktop (hoverCapable = true): image chip gets PopoverTrigger and opens size-48 object-contain preview on hover
      stubHover(true)
      const removePendingFile = vi.fn()
      const desktopView = render(createElement(ComposerView, baseProps({
        pendingFiles,
        removePendingFile,
      })))
      const triggers = desktopView.container.querySelectorAll<HTMLElement>('[data-slot="popover-trigger"]')
      expect(triggers).toHaveLength(1)
      expect(triggers[0]!.textContent).toContain("poster.webp")

      const user = setupUser()
      await user.hover(triggers[0]!)

      await waitFor(() => {
        const popup = document.querySelector<HTMLElement>('[data-slot="composer-image-preview-popover"]')
        expect(popup).not.toBeNull()
        const frame = popup!.firstElementChild as HTMLElement
        expect(frame).toHaveClass("size-48", "bg-muted/40")
        const previewImg = frame.querySelector<HTMLImageElement>("img")!
        expect(previewImg).toHaveAttribute("src", "blob:poster")
        expect(previewImg).toHaveAttribute("alt", "poster.webp")
        expect(previewImg).toHaveClass("object-contain")
      })

      // Remove button stays a sibling outside PopoverTrigger so role="button" name="Remove file" matches exactly once per chip
      const removeButtons = desktopView.getAllByRole("button", { name: /Remove file/ })
      expect(removeButtons).toHaveLength(2)
      expect(triggers[0]!.contains(removeButtons[0]!)).toBe(false)
      fireEvent.click(removeButtons[0]!)
      expect(removePendingFile).toHaveBeenCalledExactlyOnceWith(0)
      desktopView.unmount()

      // Touch / non-hover device (hoverCapable = false): thumbnail stays visible, no hover popover trigger
      stubHover(false)
      const touchView = render(createElement(ComposerView, baseProps({ pendingFiles })))
      expect(touchView.container.querySelectorAll('img[data-slot="composer-pending-thumbnail"]')).toHaveLength(1)
      expect(touchView.container.querySelectorAll('[data-slot="popover-trigger"]')).toHaveLength(0)
      expect(document.querySelector('[data-slot="composer-image-preview-popover"]')).toBeNull()
      touchView.unmount()
    } finally {
      restoreMatchMedia?.()
    }
  })

  it("detects Android user agents for mobile attachment menu without activating on iOS or Desktop", () => {
    expect(shouldShowMobileAttachmentMenu("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36")).toBe(true)
    expect(shouldShowMobileAttachmentMenu("Mozilla/5.0 (Linux; Android 15; Pixel 9; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36")).toBe(true)
    expect(shouldShowMobileAttachmentMenu("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148")).toBe(false)
    expect(shouldShowMobileAttachmentMenu("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1")).toBe(false)
    expect(shouldShowMobileAttachmentMenu("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")).toBe(false)
    expect(shouldShowMobileAttachmentMenu("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")).toBe(false)
    expect(shouldShowMobileAttachmentMenu("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")).toBe(false)
  })

  it.each([
    { label: "Desktop", ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36" },
    { label: "iOS", ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148" },
  ])("triggers file picker directly on $label without rendering the Android attachment menu", ({ ua }) => {
    const uaDescriptor = Object.getOwnPropertyDescriptor(window.navigator, "userAgent")
    Object.defineProperty(window.navigator, "userAgent", { configurable: true, value: ua })
    try {
      const onUploadFile = vi.fn()
      const view = render(createElement(ComposerView, baseProps({ onUploadFile })))
      expect(view.container.querySelectorAll('input[type="file"]')).toHaveLength(1)
      expect(view.container.querySelector('[data-slot="composer-camera-input"]')).toBeNull()
      expect(view.container.querySelector('[data-slot="composer-photo-library-input"]')).toBeNull()

      fireEvent.click(view.getByTestId(tid.composerAttach))
      expect(onUploadFile).toHaveBeenCalledOnce()
      expect(document.querySelector('[data-slot="composer-attach-menu"]')).toBeNull()
      view.unmount()
    } finally {
      if (uaDescriptor) Object.defineProperty(window.navigator, "userAgent", uaDescriptor)
      else Reflect.deleteProperty(window.navigator, "userAgent")
    }
  })

  it("opens a 3-item attachment menu on Android wired to dedicated camera, photo library, and general file inputs", async () => {
    const uaDescriptor = Object.getOwnPropertyDescriptor(window.navigator, "userAgent")
    Object.defineProperty(window.navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36",
    })
    try {
      const user = setupUser()
      const onUploadFile = vi.fn()
      const onFileSelect = vi.fn()
      const view = render(createElement(ComposerView, baseProps({ onUploadFile, onFileSelect })))

      const generalInput = view.getByTestId(tid.composerFileInput) as HTMLInputElement
      const cameraInput = view.container.querySelector<HTMLInputElement>('[data-slot="composer-camera-input"]')!
      const photoLibraryInput = view.container.querySelector<HTMLInputElement>('[data-slot="composer-photo-library-input"]')!
      expect(generalInput).toHaveAttribute("multiple")
      expect(cameraInput).toHaveAttribute("accept", "image/*")
      expect(cameraInput).toHaveAttribute("capture", "environment")
      expect(cameraInput).not.toHaveAttribute("multiple")
      expect(photoLibraryInput).toHaveAttribute("accept", "image/*,video/*")
      expect(photoLibraryInput).toHaveAttribute("multiple")
      expect(photoLibraryInput).not.toHaveAttribute("capture")

      const cameraClick = vi.spyOn(cameraInput, "click").mockImplementation(() => {})
      const photoLibraryClick = vi.spyOn(photoLibraryInput, "click").mockImplementation(() => {})

      const attachButton = view.getByTestId(tid.composerAttach)
      await user.click(attachButton)
      expect(onUploadFile).not.toHaveBeenCalled()

      await waitFor(() => {
        expect(document.querySelector('[data-slot="composer-attach-menu"]')).not.toBeNull()
      })
      expect(view.getByRole("menuitem", { name: "Take photo" })).toBeInTheDocument()
      expect(view.getByRole("menuitem", { name: "Photo library" })).toBeInTheDocument()
      expect(view.getByRole("menuitem", { name: "Choose files" })).toBeInTheDocument()

      await user.click(view.getByRole("menuitem", { name: "Take photo" }))
      expect(cameraClick).toHaveBeenCalledOnce()

      const photoFile = new File(["img"], "camera.jpg", { type: "image/jpeg" })
      fireEvent.change(cameraInput, { target: { files: [photoFile] } })
      expect(onFileSelect).toHaveBeenCalledTimes(1)
      expect(cameraInput.value).toBe("")

      await user.click(attachButton)
      await waitFor(() => {
        expect(view.getByRole("menuitem", { name: "Photo library" })).toBeInTheDocument()
      })
      await user.click(view.getByRole("menuitem", { name: "Photo library" }))
      expect(photoLibraryClick).toHaveBeenCalledOnce()

      const videoFile = new File(["vid"], "clip.mp4", { type: "video/mp4" })
      fireEvent.change(photoLibraryInput, { target: { files: [photoFile, videoFile] } })
      expect(onFileSelect).toHaveBeenCalledTimes(2)
      expect(photoLibraryInput.value).toBe("")

      await user.click(attachButton)
      await waitFor(() => {
        expect(view.getByRole("menuitem", { name: "Choose files" })).toBeInTheDocument()
      })
      await user.click(view.getByRole("menuitem", { name: "Choose files" }))
      expect(onUploadFile).toHaveBeenCalledOnce()

      view.unmount()
    } finally {
      if (uaDescriptor) Object.defineProperty(window.navigator, "userAgent", uaDescriptor)
      else Reflect.deleteProperty(window.navigator, "userAgent")
    }
  })

  it("opens the Android attachment menu on touch while TipTap is focused and preserves editor focus across open, item press, and dismiss", async () => {
    const uaDescriptor = Object.getOwnPropertyDescriptor(window.navigator, "userAgent")
    Object.defineProperty(window.navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36",
    })
    try {
      const user = setupUser()
      const onUploadFile = vi.fn()
      const editorContent = createElement("div", {
        contentEditable: true,
        role: "textbox",
        "aria-label": "Focused draft",
        tabIndex: 0,
        suppressContentEditableWarning: true,
      }, "Draft text")
      const view = render(createElement(ComposerView, baseProps({
        editor: { isFocused: true } as unknown as Editor,
        editorContent,
        onUploadFile,
      })))

      const editorEl = view.getByRole("textbox", { name: "Focused draft" })
      const attachButton = view.getByTestId(tid.composerAttach)
      const cameraInput = view.container.querySelector<HTMLInputElement>('[data-slot="composer-camera-input"]')!
      const cameraClick = vi.spyOn(cameraInput, "click").mockImplementation(() => {})
      editorEl.focus()
      expect(editorEl).toHaveFocus()

      const touchPointerDown = new MouseEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
      })
      Object.defineProperties(touchPointerDown, {
        pointerType: { value: "touch" },
        isPrimary: { value: true },
      })
      act(() => {
        attachButton.dispatchEvent(touchPointerDown)
      })
      expect(touchPointerDown.defaultPrevented).toBe(false)

      const triggerMouseDown = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        detail: 1,
      })
      act(() => {
        attachButton.dispatchEvent(triggerMouseDown)
      })
      expect(triggerMouseDown.defaultPrevented).toBe(true)

      await waitFor(() => {
        expect(document.querySelector('[data-slot="composer-attach-menu"]')).not.toBeNull()
      })
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve))
      })
      expect(document.querySelector('[role="presentation"][data-base-ui-backdrop]')).toBeNull()
      expect(editorEl).toHaveFocus()

      const takePhotoItem = view.getByRole("menuitem", { name: "Take photo" })
      const itemPointerDown = new MouseEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
      })
      Object.defineProperties(itemPointerDown, {
        pointerType: { value: "touch" },
        isPrimary: { value: true },
      })
      act(() => {
        takePhotoItem.dispatchEvent(itemPointerDown)
      })
      expect(itemPointerDown.defaultPrevented).toBe(false)

      act(() => {
        takePhotoItem.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, cancelable: true }))
      })
      expect(editorEl).toHaveFocus()

      const itemMouseDown = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        detail: 1,
      })
      act(() => {
        takePhotoItem.dispatchEvent(itemMouseDown)
      })
      expect(itemMouseDown.defaultPrevented).toBe(true)
      expect(editorEl).toHaveFocus()

      fireEvent.click(takePhotoItem, { detail: 1 })
      expect(cameraClick).toHaveBeenCalledOnce()
      await waitFor(() => {
        expect(document.querySelector('[data-slot="composer-attach-menu"]')).toBeNull()
      })
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve))
      })
      expect(editorEl).toHaveFocus()

      const reopenPointerDown = new MouseEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
      })
      Object.defineProperties(reopenPointerDown, {
        pointerType: { value: "touch" },
        isPrimary: { value: true },
      })
      act(() => {
        attachButton.dispatchEvent(reopenPointerDown)
        attachButton.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 }))
      })
      await waitFor(() => {
        expect(document.querySelector('[data-slot="composer-attach-menu"]')).not.toBeNull()
      })
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve))
      })
      expect(editorEl).toHaveFocus()

      const dismissPointerDown = new MouseEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
      })
      Object.defineProperties(dismissPointerDown, {
        pointerType: { value: "touch" },
        isPrimary: { value: true },
      })
      act(() => {
        attachButton.dispatchEvent(dismissPointerDown)
        attachButton.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 }))
      })
      await waitFor(() => {
        expect(document.querySelector('[data-slot="composer-attach-menu"]')).toBeNull()
      })
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve))
      })
      expect(editorEl).toHaveFocus()

      attachButton.focus()
      await user.keyboard("{Enter}")
      const menu = await waitFor(() => {
        const node = document.querySelector<HTMLElement>('[data-slot="composer-attach-menu"]')
        expect(node).not.toBeNull()
        return node!
      })
      await waitFor(() => {
        expect(menu.contains(document.activeElement)).toBe(true)
      })

      view.unmount()
    } finally {
      if (uaDescriptor) Object.defineProperty(window.navigator, "userAgent", uaDescriptor)
      else Reflect.deleteProperty(window.navigator, "userAgent")
    }
  })

  it("focuses the editor when clicking the outer padding of the composer container", () => {
    const focus = vi.fn()
    const editor = { isFocused: false, commands: { focus } } as unknown as Editor
    const view = render(createElement(ComposerView, baseProps({
      editor,
      editorContent: createElement("div", { contentEditable: true, role: "textbox", "aria-label": "Draft", suppressContentEditableWarning: true }, "Body"),
    })))
    const container = view.getByTestId(tid.composerInput)
    fireEvent.click(container)
    expect(focus).toHaveBeenCalledOnce()
    // Clicking directly inside contenteditable does not duplicate programmatic focus.
    fireEvent.click(view.getByRole("textbox", { name: "Draft" }))
    expect(focus).toHaveBeenCalledOnce()
  })

  it("arranges pending attachment chips in a 2-column mobile grid with truncation while preserving desktop wrap and pre-rAF sibling layout", () => {
    const files: PendingFile[] = [
      {
        draftId: "a1",
        file: new File(["img"], "very-long-mobile-screenshot-name-01.png", { type: "image/png" }),
        thumbnailUrl: "blob:thumb-1",
        thumbnailBlob: null,
        width: 1200,
        height: 900,
      },
      {
        draftId: "a2",
        file: new File(["doc"], "quarterly-architecture-notes-final.pdf", { type: "application/pdf" }),
        thumbnailUrl: null,
        thumbnailBlob: null,
      },
      {
        draftId: "a3",
        file: new File(["img"], "uploading-photo-capture.png", { type: "image/png" }),
        thumbnailUrl: null,
        thumbnailBlob: null,
        preparing: true,
      },
    ]
    const removePendingFile = vi.fn()
    const view = render(createElement(ComposerView, baseProps({ pendingFiles: files, removePendingFile })))

    const tray = view.container.querySelector<HTMLElement>('[data-slot="composer-pending-attachments"]')!
    const composerBase = view.container.querySelector<HTMLElement>('[data-slot="community-composer-base"]')!
    expect(tray).not.toBeNull()
    expect(composerBase.contains(tray)).toBe(true)
    expect(tray).toHaveClass("grid", "grid-cols-2", "items-start", "px-3", "pt-3", "sm:flex", "sm:flex-wrap")

    const chips = view.container.querySelectorAll<HTMLElement>('[data-slot="composer-pending-attachment-chip"]')
    expect(chips).toHaveLength(3)
    for (const chip of chips) {
      expect(chip).toHaveClass("min-w-0", "max-w-full", "rounded-lg", "sm:min-h-9.5", "sm:rounded-md")
    }

    const firstLabel = view.getByText("very-long-mobile-screenshot-name-01.png")
    expect(firstLabel).toHaveClass("min-w-0", "flex-1", "truncate", "sm:max-w-30", "sm:flex-none")
    expect(view.container.querySelector("[data-file-icon]")).toHaveClass("shrink-0")

    const spinner = view.container.querySelector('[data-slot="composer-pending-spinner"]')
    expect(spinner).toHaveClass("shrink-0", "animate-spin", "motion-reduce:animate-none")
    expect(spinner).toHaveAttribute("aria-hidden", "true")

    const status = view.getByRole("status")
    expect(status).toHaveTextContent("Preparing…")
    expect(status).toHaveClass("sr-only")

    const removeButtons = view.getAllByRole("button", { name: "Remove file" })
    expect(removeButtons).toHaveLength(3)
    fireEvent.click(removeButtons[2]!)
    expect(removePendingFile).toHaveBeenCalledExactlyOnceWith(2)
  })

  it("narrows inline composer quote chip max-width on mobile while preserving desktop 240px cap", () => {
    const css = resolvedRawInput0
    const mobileRule = css.match(/^\.composer-quote-chip\s*\{([^}]*)\}/m)?.[1]
    const desktopRule = css.match(/@media\s*\(min-width:\s*640px\)\s*\{\s*\.composer-quote-chip\s*\{([^}]*)\}/)?.[1]
    expect(mobileRule).toBeDefined()
    expect(mobileRule).toContain("max-width: 144px")
    expect(desktopRule).toBeDefined()
    expect(desktopRule).toContain("max-width: 240px")
  })

  it("renders reply and pending attachments seamlessly inside the unified composer canvas with zero internal dividers or fade-in", () => {
    const files: PendingFile[] = Array.from({ length: 6 }, (_, index) => ({
      draftId: `f-${index}`,
      file: new File(["x"], `very-long-attachment-filename-${index}-${"a".repeat(40)}.png`, { type: "image/png" }),
      thumbnailUrl: index === 0 ? "blob:thumb" : null,
      thumbnailBlob: null,
      preparationFailed: index === 5,
    }))
    const longReply = { authorName: "Gus", text: "Long reply preview text for truncation checks ".repeat(20) }

    // Reply-only: inside unified canvas content slot wrapped by rounded-[inherit] clip container, zero border/divider, zero fade-in
    const view = render(createElement(ComposerView, baseProps({
      replyingTo: longReply,
      onCancelReply: vi.fn(),
      showSend: true,
      sendDisabled: false,
      memesTriggerVisible: true,
      onSelectMeme: vi.fn(),
    })))
    const composerBase = view.container.querySelector<HTMLElement>('[data-slot="community-composer-base"]')!
    const composerContent = view.container.querySelector<HTMLElement>('[data-slot="composer-content"]')!
    const clipWrapper = composerContent.parentElement!
    const replyBar = view.container.querySelector<HTMLElement>('[data-slot="composer-reply-bar"]')!
    expect(composerBase).toHaveClass("rounded-(--community-composer-top-radius)")
    expect(composerBase.className).not.toContain("rounded-b-(--community-composer-top-radius)")
    expect(clipWrapper.parentElement).toBe(composerBase)
    expect(clipWrapper).toHaveClass("rounded-(--community-composer-top-radius)")
    expect(composerContent.contains(replyBar)).toBe(true)
    expect(composerContent.contains(view.getByTestId(tid.composerInput))).toBe(true)
    // Primary bottom controls stay direct children of community-composer-base (Festive Lights `>` selector contract)
    expect(view.getByTestId(tid.composerAttach).parentElement).toBe(composerBase)
    expect(view.getByTestId(tid.composerMemesTrigger).parentElement).toBe(composerBase)
    expect(view.getByTestId(tid.composerSend).parentElement).toBe(composerBase)
    expect(replyBar).toHaveClass("px-3.5", "pt-3", "pb-1.5", "sm:pb-0")
    expect(replyBar.className).not.toMatch(/\b(border|border-t|border-b|divide-y|mb-1\.5|alook-fade-in|community-composer-tray)\b/)
    expect(view.container.querySelector('[data-slot="composer-reply-preview"]')).toHaveClass("min-w-0", "flex-1", "truncate")
    expect(view.getByRole("button", { name: "Cancel reply" })).toHaveClass("shrink-0", "max-sm:-mr-1")

    // Both Reply + 6 Pending Attachments (with failed chip): both inside unified canvas, zero dividers/borders/fade-in
    view.rerender(createElement(ComposerView, baseProps({
      replyingTo: longReply,
      onCancelReply: vi.fn(),
      pendingFiles: files,
      dragging: true,
      showSend: true,
      sendDisabled: false,
    })))
    const stackedReply = view.container.querySelector<HTMLElement>('[data-slot="composer-reply-bar"]')!
    const stackedAttach = view.container.querySelector<HTMLElement>('[data-slot="composer-pending-attachments"]')!
    expect(composerContent.contains(stackedReply)).toBe(true)
    expect(composerContent.contains(stackedAttach)).toBe(true)
    expect(stackedReply).toHaveClass("px-3.5", "pt-3", "pb-1")
    expect(stackedAttach).toHaveClass("px-3", "pt-1", "pb-2", "sm:pb-0.5")
    expect(stackedAttach.className).not.toMatch(/\b(border|border-t|border-b|divide-y|mb-1\.5|alook-fade-in|community-composer-tray)\b/)
    expect(composerBase).toHaveClass("rounded-(--community-composer-top-radius)")
    expect(view.container.querySelectorAll('[data-slot="composer-pending-attachment-chip"]')).toHaveLength(6)
    expect(view.container.querySelector('[data-slot="composer-pending-thumbnail"]')).toHaveClass("ring-1", "ring-foreground/8")
    expect(view.getByRole("alert")).toHaveClass("basis-full", "text-destructive")
    expect(view.getAllByRole("button", { name: "Remove file" })).toHaveLength(6)

    // Switch Reply+Attachments -> Attachments-only: top padding aligns to pt-3 (12px) matching left/right px-3 (12px)
    view.rerender(createElement(ComposerView, baseProps({
      pendingFiles: files.slice(0, 2),
      showSend: true,
      sendDisabled: false,
    })))
    const soloAttach = view.container.querySelector<HTMLElement>('[data-slot="composer-pending-attachments"]')!
    expect(composerContent.contains(soloAttach)).toBe(true)
    expect(soloAttach).toHaveClass("px-3", "pt-3", "pb-2", "sm:pb-0.5")
    expect(view.container.querySelector('[data-slot="composer-reply-bar"]')).toBeNull()

    // Forum thread body with attachments keeps frameless base and inner attachments padding
    view.rerender(createElement(ComposerView, baseProps({
      isForumThreadBody: true,
      pendingFiles: files.slice(0, 1),
    })))
    expect(composerBase).toHaveClass("bg-transparent", "ring-0", "rounded-(--community-composer-top-radius)")
    const forumAttach = view.container.querySelector<HTMLElement>('[data-slot="composer-pending-attachments"]')!
    expect(composerContent.contains(forumAttach)).toBe(true)
    expect(forumAttach).toHaveClass("px-2", "pt-2", "pb-1")
  })

  it("snaps text-only height changes in 0ms, morphs only structural reply/attachment changes via inner clipRef, honors motionScopeKey, and disables motion for forum thread bodies", () => {
    const observers = new Map<ResizeObserverCallback, Set<Element>>()
    const OriginalResizeObserver = globalThis.ResizeObserver
    const originalAnimate = HTMLElement.prototype.animate
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation(createMatchMediaMock(false))
    const animate = vi.fn(() => ({
      cancel: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }) as unknown as Animation)
    HTMLElement.prototype.animate = animate
    class MockRO implements ResizeObserver {
      private cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) { this.cb = cb; observers.set(cb, new Set()) }
      observe(target: Element) { observers.get(this.cb)?.add(target) }
      unobserve(target: Element) { observers.get(this.cb)?.delete(target) }
      disconnect() { observers.delete(this.cb) }
    }
    globalThis.ResizeObserver = MockRO
    const isObserving = (target: Element) => [...observers.values()].some((targets) => targets.has(target))
    const emitSize = (target: Element, height: number) => {
      const entry = { target, borderBoxSize: [{ inlineSize: 600, blockSize: height }], contentRect: { width: 600, height } } as unknown as ResizeObserverEntry
      for (const [cb, targets] of [...observers.entries()]) {
        if (targets.has(target)) cb([entry], {} as ResizeObserver)
      }
    }
    const setHeight = (base: HTMLElement, content: HTMLElement, height: number) => {
      Object.defineProperty(base, "offsetHeight", { configurable: true, get: () => height })
      Object.defineProperty(base, "clientHeight", { configurable: true, get: () => height })
      Object.defineProperty(content, "offsetWidth", { configurable: true, get: () => 600 })
      Object.defineProperty(content, "offsetHeight", { configurable: true, get: () => height })
    }

    try {
      const view = render(createElement(ComposerView, baseProps({ motionScopeKey: "channel-1" })))
      const slot = view.container.querySelector<HTMLElement>('[data-slot="composer-height-slot"]')!
      const composerBase = view.container.querySelector<HTMLElement>('[data-slot="community-composer-base"]')!
      const content = view.container.querySelector<HTMLElement>('[data-slot="composer-content"]')!
      const clip = content.parentElement!
      setHeight(composerBase, content, 48)
      expect(isObserving(content)).toBe(true)

      // Text-only multiline resize (no reply/attachment tray change) updates in 0ms with zero WAAPI calls
      emitSize(content, 48)
      setHeight(composerBase, content, 120)
      emitSize(content, 120)
      expect(animate).not.toHaveBeenCalled()
      expect(slot.style.minHeight).toBe("120px")
      expect(clip.style.overflow).toBe("")

      // Opening reply bar changes structural trayMorphKey -> synchronous pre-paint 135ms morph with strict clipRef
      setHeight(composerBase, content, 148)
      view.rerender(createElement(ComposerView, baseProps({
        motionScopeKey: "channel-1",
        replyingTo: { authorName: "Gus", text: "Check clip bounds" },
      })))
      expect(animate).toHaveBeenCalledTimes(1)
      expect(animate.mock.calls[0]).toEqual([
        [{ height: "120px" }, { height: "148px" }],
        { duration: 135, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
      ])
      expect(composerBase.style.overflow).toBe("")
      expect(composerBase.style.position).toBe("")
      expect(clip.style.overflow).toBe("hidden")
      expect(clip.style.flex).toBe("1 1 0%")
      expect(clip.style.height).toBe("100%")
      expect(clip.style.maxHeight).toBe("100%")

      // Adding a failed pending file changes trayMorphKey (count + failed count)
      const failedFile = {
        draftId: "f-1",
        file: new File(["x"], "broken.png", { type: "image/png" }),
        thumbnailUrl: null,
        thumbnailBlob: null,
        preparationFailed: true,
      }
      Object.defineProperty(content, "offsetHeight", { configurable: true, get: () => 204 })
      view.rerender(createElement(ComposerView, baseProps({
        motionScopeKey: "channel-1",
        replyingTo: { authorName: "Gus", text: "Check clip bounds" },
        pendingFiles: [failedFile],
      })))
      expect(animate).toHaveBeenCalledTimes(2)
      expect(animate.mock.calls[1]).toEqual([
        [{ height: "148px" }, { height: "204px" }],
        { duration: 135, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
      ])

      // Switching motionScopeKey resets observer without animating even if reply/files clear at the same time
      setHeight(composerBase, content, 48)
      view.rerender(createElement(ComposerView, baseProps({ motionScopeKey: "channel-2" })))
      expect(clip.style.overflow).toBe("")
      emitSize(content, 48)
      expect(animate).toHaveBeenCalledTimes(2)

      // Forum thread body disables height motion completely
      view.rerender(createElement(ComposerView, baseProps({
        motionScopeKey: "channel-2",
        isForumThreadBody: true,
        replyingTo: { authorName: "Gus", text: "Ignored in forum body" },
      })))
      expect(isObserving(content)).toBe(false)
      emitSize(content, 120)
      expect(animate).toHaveBeenCalledTimes(2)
      view.unmount()
    } finally {
      matchMediaSpy.mockRestore()
      globalThis.ResizeObserver = OriginalResizeObserver
      HTMLElement.prototype.animate = originalAnimate
    }
  })
})
