import { forwardRef, createElement, createRef } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, waitFor } from "@/test/react-dom-harness"
import { ConversationActivityContext } from "@/contexts/view-activity"
import { prefillComposerDraft } from "@/lib/community/messages/composer-draft"
import { schedulePostFrame } from "@/lib/post-frame"
import { renderCommunity as render } from "@/test/community-owner-harness"

const mocks = vi.hoisted(() => ({
  useEditor: vi.fn(),
  useFileAttachments: vi.fn(),
  prepareCommunityImage: vi.fn(),
  useSuggestions: vi.fn(),
  clearDraft: vi.fn(),
  readDraft: vi.fn(),
  writeDraft: vi.fn(),
  detectMentionType: vi.fn(),
  addPendingFiles: vi.fn(),
  appendAttachmentSession: vi.fn(),
  clearAttachmentSession: vi.fn(),
  readAttachmentSession: vi.fn(),
  removeAttachmentFiles: vi.fn(),
  transferAttachmentSession: vi.fn(),
  toastInfo: vi.fn(),
  toastError: vi.fn(),
  buildPasteDom: vi.fn(),
  fromSchema: vi.fn(),
  parseSlice: vi.fn(),
  normalizeHardBreak: vi.fn(),
  composerDocumentExtensions: vi.fn(),
  preservePlainTextPaste: vi.fn(),
  serializeDocument: vi.fn(),
  textSelectionAtEnd: vi.fn(),
  hoverCapable: true,
}))

vi.mock("@tiptap/react", () => ({
  useEditor: (...args: unknown[]) => mocks.useEditor(...args),
}))
vi.mock("@tiptap/pm/model", () => ({
  DOMParser: {
    fromSchema: (...args: unknown[]) => mocks.fromSchema(...args),
  },
}))
vi.mock("@tiptap/pm/state", () => ({
  TextSelection: {
    atEnd: (...args: unknown[]) => mocks.textSelectionAtEnd(...args),
  },
}))
vi.mock("@/hooks/use-file-attachments", () => ({
  useFileAttachments: (...args: unknown[]) =>
    mocks.useFileAttachments(...args),
}))
vi.mock("@/lib/image-thumbnail", () => ({
  prepareCommunityImage: (...args: unknown[]) => mocks.prepareCommunityImage(...args),
  generateThumbnail: vi.fn(),
}))
vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => mocks.hoverCapable,
}))
vi.mock("@/lib/community/messages/composer-draft", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community/messages/composer-draft")>()
  return {
    ...actual,
    clearComposerDraft: (...args: unknown[]) => mocks.clearDraft(...args),
    flushComposerDraft: vi.fn(),
    readComposerDraft: (...args: unknown[]) => mocks.readDraft(...args),
    scheduleComposerDraftWrite: (...args: unknown[]) => mocks.writeDraft(...args),
    writeComposerDraft: (...args: unknown[]) => mocks.writeDraft(...args),
  }
})
vi.mock("@/lib/community/messages/composer-attachment-session", () => ({
  appendComposerAttachmentSession: (...args: unknown[]) => mocks.appendAttachmentSession(...args),
  clearComposerAttachmentSession: (...args: unknown[]) => mocks.clearAttachmentSession(...args),
  readComposerAttachmentSession: (...args: unknown[]) => mocks.readAttachmentSession(...args),
  removeComposerAttachmentSessionFiles: (...args: unknown[]) => mocks.removeAttachmentFiles(...args),
  transferComposerAttachmentSession: (...args: unknown[]) => mocks.transferAttachmentSession(...args),
}))
vi.mock("sonner", () => ({
  toast: {
    info: (...args: unknown[]) => mocks.toastInfo(...args),
    error: (...args: unknown[]) => mocks.toastError(...args),
  },
}))
vi.mock("@/lib/community/messages/mention-extension", () => ({
  detectMentionType: (...args: unknown[]) => mocks.detectMentionType(...args),
}))
vi.mock("@/lib/community/messages/paste-plain-text", () => ({
  buildPasteDom: (...args: unknown[]) => mocks.buildPasteDom(...args),
}))
vi.mock("./use-composer-suggestions", () => ({
  useComposerSuggestions: (...args: unknown[]) =>
    mocks.useSuggestions(...args),
}))
vi.mock("./consecutive-hard-break", () => ({
  normalizeConsecutiveTerminalHardBreak: (...args: unknown[]) =>
    mocks.normalizeHardBreak(...args),
}))
vi.mock("./composer-schema", () => ({
  composerDocumentExtensions: (...args: unknown[]) =>
    mocks.composerDocumentExtensions(...args),
  hasSendableContent: (doc: { isEmpty?: () => boolean } | undefined) => !(doc?.isEmpty?.() ?? false),
  isVisuallyBareEmpty: (doc: { isEmpty?: () => boolean } | undefined) => Boolean(doc?.isEmpty?.()),
  normalizeComposerPaste: (...args: unknown[]) =>
    mocks.preservePlainTextPaste(...args),
  serializeComposerDocument: (...args: unknown[]) =>
    mocks.serializeDocument(...args),
  serializeComposerTextWithoutQuotes: (...args: unknown[]) =>
    mocks.serializeDocument(...args),
}))

import { useComposerController } from "./use-composer-controller"
import type { ComposerHandle, ComposerProps } from "./composer-types"
import type { PendingFile } from "@/hooks/use-file-attachments"

let controllerView: ReturnType<typeof useComposerController>

type EditorOptions = {
  editable?: boolean
  extensions: unknown[]
  editorProps: {
    attributes: () => Record<string, string>
    handleKeyDown: (_view: unknown, event: KeyboardEvent) => boolean
    handleDOMEvents: {
      compositionstart: () => boolean
      compositionend: () => boolean
      compositioncancel?: () => boolean
      input?: (_view: unknown, event: Event) => boolean
      beforeinput?: (_view: unknown, event: Event) => boolean
      keydown?: (_view: unknown, event: KeyboardEvent) => boolean
      paste: (_view: unknown, event: ClipboardEvent) => boolean
    }
    handlePaste: (_view: unknown, event: ClipboardEvent, slice?: unknown) => boolean
    clipboardTextParser: (text: string, context: never) => unknown
  }
  onCreate?: (props: { editor: TestEditor }) => void
  onUpdate: (props: { editor: TestEditor }) => void
  onBlur: (props: { editor: TestEditor }) => void
}

type TestEditor = {
  on: ReturnType<typeof vi.fn>
  off: ReturnType<typeof vi.fn>
  isFocused: boolean
  isDestroyed: boolean
  isEmpty: boolean
  getText: ReturnType<typeof vi.fn<(options?: { blockSeparator?: string }) => string>>
  getJSON: ReturnType<typeof vi.fn>
  options?: { editable?: boolean }
  state: {
    tr: {
      setSelection?: ReturnType<typeof vi.fn>
    }
    selection: {
      from: number
      to: number
      eq?: ReturnType<typeof vi.fn>
    }
    doc: {
      content: { size: number }
      isEmpty?: () => boolean
      textBetween: ReturnType<typeof vi.fn>
    }
  }
  view: {
    composing?: boolean
    dispatch: ReturnType<typeof vi.fn>
    focus?: ReturnType<typeof vi.fn>
    dom: {
      setAttribute: ReturnType<typeof vi.fn>
      getAttribute?: ReturnType<typeof vi.fn>
      contains?: ReturnType<typeof vi.fn>
      blur?: ReturnType<typeof vi.fn>
    }
  }
  setEditable: ReturnType<typeof vi.fn>
  commands: {
    blur: ReturnType<typeof vi.fn>
    clearContent: ReturnType<typeof vi.fn>
    focus: ReturnType<typeof vi.fn>
    liftEmptyBlock: ReturnType<typeof vi.fn>
    setContent: ReturnType<typeof vi.fn>
    splitListItem: ReturnType<typeof vi.fn>
    undoInputRule: ReturnType<typeof vi.fn>
  }
  chain: ReturnType<typeof vi.fn>
}

const Harness = forwardRef<ComposerHandle, ComposerProps>(
  function Harness(props, ref) {
    const view = useComposerController(props, ref)
    controllerView = view
    return createElement("div", { "data-controller-probe": "" })
  },
)

describe("useComposerController", () => {
  let editorOptions: EditorOptions
  let destroyCallback: () => void
  let pendingFiles: PendingFile[]
  let editor: TestEditor
  let clearContent: ReturnType<typeof vi.fn>
  let focus: ReturnType<typeof vi.fn>
  let viewFocus: ReturnType<typeof vi.fn>
  let setContent: ReturnType<typeof vi.fn>
  let dispatch: ReturnType<typeof vi.fn>
  let setDomAttribute: ReturnType<typeof vi.fn>
  let transaction: { setSelection: ReturnType<typeof vi.fn> }
  let chainFocus: ReturnType<typeof vi.fn>
  let insertContent: ReturnType<typeof vi.fn>
  let run: ReturnType<typeof vi.fn>
  let clearPendingFiles: ReturnType<typeof vi.fn>
  let transferPendingFiles: ReturnType<typeof vi.fn>
  let restorePendingFiles: ReturnType<typeof vi.fn>
  let awaitPendingFiles: ReturnType<typeof vi.fn>
  let resetPopups: ReturnType<typeof vi.fn>
  let filePickerClick: ReturnType<typeof vi.fn>
  let handleDropRaw: ReturnType<typeof vi.fn>
  let mentionPopupRef: { current: { items: unknown[]; command: null | ReturnType<typeof vi.fn> } }
  let channelRefPopupRef: { current: { items: unknown[]; command: null | ReturnType<typeof vi.fn> } }

  beforeEach(() => {
    vi.clearAllMocks()
    pendingFiles = []
    clearContent = vi.fn()
    focus = vi.fn()
    viewFocus = vi.fn()
    setContent = vi.fn()
    dispatch = vi.fn()
    setDomAttribute = vi.fn()
    transaction = { setSelection: vi.fn((selection: unknown) => ({ selection })) }
    run = vi.fn()
    insertContent = vi.fn(() => ({ run }))
    chainFocus = vi.fn(() => ({ insertContent }))
    clearPendingFiles = vi.fn()
    transferPendingFiles = vi.fn()
    restorePendingFiles = vi.fn()
    awaitPendingFiles = vi.fn(async () => pendingFiles)
    resetPopups = vi.fn()
    filePickerClick = vi.fn()
    handleDropRaw = vi.fn()
    mentionPopupRef = { current: { items: [], command: null } }
    channelRefPopupRef = { current: { items: [], command: null } }
    editor = {
      on: vi.fn((_event, callback) => { destroyCallback = callback }),
      off: vi.fn(),
      isFocused: true,
      isDestroyed: false,
      isEmpty: false,
      getText: vi.fn(() => "  hello @everyone  "),
      getJSON: vi.fn(() => ({ type: "doc" })),
      state: {
        tr: transaction,
        selection: {
          from: 5,
          to: 5,
          eq: vi.fn((other: { from: number; to: number }) => other.from === 5 && other.to === 5),
        },
        doc: {
          content: { size: 10 },
          isEmpty: () => editor.isEmpty,
          textBetween: vi.fn((from: number, to: number) => to === 5 ? "o" : from === 5 ? "w" : ""),
        },
      },
      view: {
        dispatch,
        focus: viewFocus,
        dom: { setAttribute: setDomAttribute, contains: vi.fn(() => false) },
      },
      setEditable: vi.fn(),
      commands: {
        blur: vi.fn(),
        clearContent,
        focus,
        liftEmptyBlock: vi.fn(() => false),
        setContent,
        splitListItem: vi.fn(() => false),
        undoInputRule: vi.fn(() => false),
      },
      chain: vi.fn(() => ({ focus: chainFocus })),
    }
    mocks.composerDocumentExtensions.mockReturnValue([{ name: "document-extensions" }])
    mocks.preservePlainTextPaste.mockReturnValue(true)
    mocks.serializeDocument.mockImplementation((currentEditor: TestEditor) =>
      currentEditor.getText({ blockSeparator: "\n\n" }),
    )
    mocks.textSelectionAtEnd.mockImplementation((doc: { content: { size: number } }) => ({
      from: doc.content.size,
      to: doc.content.size,
    }))
    mocks.fromSchema.mockReturnValue({ parseSlice: mocks.parseSlice })
    mocks.useEditor.mockImplementation((options) => {
      editorOptions = options
      return editor
    })
    mocks.useFileAttachments.mockImplementation(() => ({
      pendingFiles,
      readPendingFiles: () => pendingFiles,
      clearPendingFiles,
      transferPendingFiles,
      restorePendingFiles,
      awaitPendingFiles,
      addPendingFiles: mocks.addPendingFiles,
      fileInputRef: { current: { click: filePickerClick } },
      handleFileSelect: vi.fn(),
      removePendingFile: vi.fn(),
      dragging: false,
      handleDragEnter: vi.fn(),
      handleDragLeave: vi.fn(),
      handleDragOver: vi.fn(),
      handleDrop: handleDropRaw,
    }))
    const mentionExtension = { name: "mention" }
    const channelRefExtension = { name: "channel-ref" }
    mocks.useSuggestions.mockImplementation(() => ({
      mentionPopup: { items: [], selectedIndex: 0, command: null, getRect: null },
      mentionPresentation: { status: "ready" },
      mentionPopupRef,
      mentionExtension,
      channelRefPopup: { items: [], selectedIndex: 0, command: null, getRect: null },
      channelRefPresentation: { status: "loading" },
      channelRefPopupRef,
      channelRefExtension,
      resetPopups,
    }))
    mocks.detectMentionType.mockReturnValue("everyone")
    mocks.normalizeHardBreak.mockReturnValue(false)
    mocks.readDraft.mockReturnValue(null)
    mocks.readAttachmentSession.mockReturnValue([])
    mocks.appendAttachmentSession.mockReturnValue({ accepted: true, evictedScopes: 0 })
    mocks.hoverCapable = true
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  const acceptedProps = (
    onAcceptSend: Extract<
      ComposerProps,
      { sendContract: "accepted" }
    >["onAcceptSend"],
  ): ComposerProps => ({
    channel: "general",
    context: "channel",
    members: [],
    sendContract: "accepted",
    onAcceptSend,
    draftKey: "server/channel",
  })

  const enter = async (shiftKey = false, { metaKey = false, ctrlKey = false } = {}) => {
    const preventDefault = vi.fn()
    await act(async () => {
      editorOptions.editorProps.handleKeyDown({} as never, {
        key: "Enter",
        shiftKey,
        metaKey,
        ctrlKey,
        isComposing: false,
        preventDefault,
      } as unknown as KeyboardEvent)
      await Promise.resolve()
      await Promise.resolve()
    })
    return preventDefault
  }

  it("enables the Community thumbnail policy at the composer boundary", async () => {
    render(createElement(Harness, acceptedProps(vi.fn(() => true))))

    expect(mocks.useFileAttachments).toHaveBeenCalledWith("viewer:server/channel")
  })

  it.each(["before-send", "during-send"])("keeps selected files and text unsent when preparation fails %s", async (timing) => {
    const { useFileAttachments: realHook } = await vi.importActual<typeof import("@/hooks/use-file-attachments")>("@/hooks/use-file-attachments")
    let files!: ReturnType<typeof realHook>
    mocks.useFileAttachments.mockImplementation((options: Parameters<typeof realHook>[0]) => {
      files = realHook(options)
      return files
    })
    let fail!: (error: Error) => void
    mocks.prepareCommunityImage.mockReturnValue(new Promise((_, reject) => { fail = reject }))
    const accept = vi.fn(() => true)
    render(createElement(Harness, acceptedProps(accept)))
    act(() => editorOptions.onUpdate({ editor }))
    const file = new File(["image"], "broken.png", { type: "image/png" })
    let preparation!: Promise<void>
    act(() => { preparation = files.addPendingFiles([file]) })
    await waitFor(() => expect(mocks.prepareCommunityImage).toHaveBeenCalledOnce())
    if (timing === "during-send") await enter()
    await act(async () => { fail(new Error("decode failed")); await preparation })
    if (timing === "before-send") await enter()
    await waitFor(() => expect(controllerView.sending).toBe(false))
    expect(controllerView.sendDisabled).toBe(true)
    expect(accept).not.toHaveBeenCalled()
    expect(clearContent).not.toHaveBeenCalled()
    expect(mocks.clearDraft).not.toHaveBeenCalled()
    expect(mocks.clearAttachmentSession).not.toHaveBeenCalled()
    expect(mocks.transferAttachmentSession).not.toHaveBeenCalled()
    expect(files.pendingFiles).toEqual([expect.objectContaining({ file, preparationFailed: true })])

    act(() => files.removePendingFile(0))
    await enter()
    await waitFor(() => expect(accept).toHaveBeenCalledExactlyOnceWith("hello @everyone", undefined, "everyone"))
    expect(clearContent).toHaveBeenCalledOnce()
    expect(mocks.clearDraft).toHaveBeenCalledOnce()
  })

  it("forwards the optional channel source into suggestions and its presentation into the view", async () => {
    const channelRefCandidateSource = { loading: true, failed: false }
    const props = {
      ...acceptedProps(vi.fn(() => true)),
      channelRefCandidateSource,
    }
    render(createElement(Harness, props))

    expect(mocks.useSuggestions).toHaveBeenCalledWith(expect.objectContaining({
      channelRefCandidateSource,
    }))
    expect(controllerView).toMatchObject({
      channelRefPresentation: { status: "loading" },
    })
  })

  it("retains everything after false/throw, unlocks, and clears only on accepted true", async () => {
    const file = new File(["x"], "notes.txt", { type: "text/plain" })
    pendingFiles = [{ file, thumbnailUrl: null, thumbnailBlob: null }]
    const reject = vi.fn(() => false)
    const renderer = render(createElement(Harness, acceptedProps(reject)))
    await enter()
    expect(reject).toHaveBeenCalledWith(
      "hello @everyone",
      [
        {
          file,
          previewObjectUrl: undefined,
          width: undefined,
          height: undefined,
        },
      ],
      "everyone",
    )
    expect(clearContent).not.toHaveBeenCalled()
    expect(mocks.clearDraft).not.toHaveBeenCalled()
    expect(transferPendingFiles).not.toHaveBeenCalled()
    expect(resetPopups).not.toHaveBeenCalled()

    const throws = vi.fn(() => {
      throw new Error("rejected")
    })
    renderer.rerender(createElement(Harness, acceptedProps(throws)))
    await enter()
    expect(throws).toHaveBeenCalledOnce()
    expect(clearContent).not.toHaveBeenCalled()
    expect(transferPendingFiles).not.toHaveBeenCalled()
    expect(resetPopups).not.toHaveBeenCalled()

    const accept = vi.fn(() => true)
    renderer.rerender(createElement(Harness, acceptedProps(accept)))
    await enter()
    expect(accept).toHaveBeenCalledOnce()
    expect(clearContent).toHaveBeenCalledOnce()
    expect(mocks.clearDraft).toHaveBeenCalledWith("viewer:server/channel")
    expect(transferPendingFiles).toHaveBeenCalledOnce()
    expect(resetPopups).toHaveBeenCalledOnce()
    expect(clearContent.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.clearDraft.mock.invocationCallOrder[0],
    )
    expect(mocks.clearDraft.mock.invocationCallOrder[0]).toBeLessThan(
      transferPendingFiles.mock.invocationCallOrder[0],
    )
    expect(transferPendingFiles.mock.invocationCallOrder[0]).toBeLessThan(
      resetPopups.mock.invocationCallOrder[0],
    )
  })

  it("awaits deferred resolve/reject without Composer-owned cleanup", async () => {
    let resolve!: () => void
    const deferred = new Promise<void>((done) => {
      resolve = done
    })
    const submit = vi.fn(() => deferred)
    const props: ComposerProps = {
      channel: "forum",
      context: "channel",
      members: [],
      sendContract: "deferred",
      mode: "forumThreadBody",
      onDeferredSubmit: submit,
    }
    const renderer = render(createElement(Harness, props))
    await enter(false, { metaKey: true })
    await enter(false, { metaKey: true })
    expect(submit).toHaveBeenCalledOnce()
    expect(clearContent).not.toHaveBeenCalled()
    await act(async () => {
      resolve()
      await deferred
    })
    expect(clearContent).not.toHaveBeenCalled()
    expect(clearPendingFiles).not.toHaveBeenCalled()
    expect(transferPendingFiles).not.toHaveBeenCalled()
    expect(resetPopups).not.toHaveBeenCalled()

    const rejected = vi.fn(async () => {
      throw new Error("mutation failed")
    })
    mocks.hoverCapable = false
    renderer.rerender(
      createElement(Harness, { ...props, onDeferredSubmit: rejected }),
    )
    await enter(false, { ctrlKey: true })
    expect(rejected).toHaveBeenCalledOnce()
    await enter(false, { metaKey: true })
    expect(rejected).toHaveBeenCalledTimes(2)
    expect(clearContent).not.toHaveBeenCalled()
    expect(resetPopups).not.toHaveBeenCalled()
  })

  it("reads popup refs at keydown time and preserves handle/paste semantics", async () => {
    const accept = vi.fn(() => true)
    const handleRef = createRef<ComposerHandle>()
    render(createElement(Harness, { ...acceptedProps(accept), ref: handleRef }))
    mentionPopupRef.current = { items: [{}], command: vi.fn() }
    const blocked = vi.fn()
    expect(
      editorOptions.editorProps.handleKeyDown({} as never, {
        key: "Enter",
        shiftKey: false,
        isComposing: false,
        preventDefault: blocked,
      } as unknown as KeyboardEvent),
    ).toBe(false)
    expect(blocked).not.toHaveBeenCalled()
    expect(accept).not.toHaveBeenCalled()

    // Active suggestion session with 0 items allows Enter send (e.g. literal `@everyone`).
    mentionPopupRef.current = { items: [], command: vi.fn() }
    await enter()
    expect(accept).toHaveBeenCalledOnce()

    accept.mockClear()
    mentionPopupRef.current = { items: [], command: null }
    await enter()
    expect(accept).toHaveBeenCalledOnce()

    const file = new File(["x"], "paste.png", { type: "image/png" })
    const items = {
      0: { kind: "file", getAsFile: () => file },
      length: 1,
    } as unknown as DataTransferItemList
    const preventDefault = vi.fn()
    expect(
      editorOptions.editorProps.handleDOMEvents.paste({} as never, {
        clipboardData: { items },
        preventDefault,
      } as unknown as ClipboardEvent),
    ).toBe(true)
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(mocks.addPendingFiles).toHaveBeenCalledWith([file], { materialize: true })
    const pasteView = { state: {} }
    const pasteSlice = { content: "parsed clipboard" }
    expect(
      editorOptions.editorProps.handlePaste(pasteView, {
        clipboardData: {
          items: { length: 0 },
          getData: (type: string) => type === "text/plain" ? "x".repeat(1_000) : "",
        },
        preventDefault: vi.fn(),
      } as unknown as ClipboardEvent, pasteSlice),
    ).toBe(true)
    expect(mocks.preservePlainTextPaste).toHaveBeenCalledWith(
      pasteView,
      "x".repeat(1_000),
      "",
      pasteSlice,
    )

    const preventLongPaste = vi.fn()
    expect(
      editorOptions.editorProps.handleDOMEvents.paste({} as never, {
        clipboardData: {
          items: { length: 0 },
          getData: () => "x".repeat(1_001),
        },
        preventDefault: preventLongPaste,
      } as unknown as ClipboardEvent),
    ).toBe(true)
    expect(preventLongPaste).toHaveBeenCalledOnce()
    const firstLongPasteFile = mocks.addPendingFiles.mock.calls.at(-1)?.[0][0] as File
    expect(firstLongPasteFile.name).toBe("copy-1.md")
    expect(firstLongPasteFile.type).toBe("text/markdown")
    expect(await firstLongPasteFile.text()).toBe("x".repeat(1_001))

    expect(
      editorOptions.editorProps.handleDOMEvents.paste({} as never, {
        clipboardData: {
          items: { length: 0 },
          getData: () => "y".repeat(1_001),
        },
        preventDefault: vi.fn(),
      } as unknown as ClipboardEvent),
    ).toBe(true)
    const secondLongPasteFile = mocks.addPendingFiles.mock.calls.at(-1)?.[0][0] as File
    expect(secondLongPasteFile.name).toBe("copy-2.md")

    handleRef.current?.focusEditor()
    expect(focus).toHaveBeenCalledWith("end")
    handleRef.current?.insertTextAtCaret("@Alice Smith#0042")
    expect(editor.chain).toHaveBeenCalled()
    expect(chainFocus).toHaveBeenCalled()
    expect(insertContent).toHaveBeenCalledWith({
      type: "text",
      text: " @Alice Smith#0042 ",
    })
    handleRef.current?.insertMentionAtCaret({
      id: "member_1",
      label: "Alice Smith#0042",
    })
    expect(insertContent).toHaveBeenLastCalledWith([
      { type: "text", text: " " },
      {
        type: "mention",
        attrs: { id: "member_1", label: "Alice Smith#0042" },
      },
      { type: "text", text: " " },
    ])
    expect(run).toHaveBeenCalled()
    handleRef.current?.openFilePicker()
    expect(filePickerClick).toHaveBeenCalledOnce()
    expect(handleRef.current?.isEmpty()).toBe(false)
    const transfersBeforeReset = transferPendingFiles.mock.calls.length
    handleRef.current?.resetAfterSubmit()
    expect(mocks.clearDraft).toHaveBeenCalledWith("viewer:server/channel")
    expect(clearPendingFiles).toHaveBeenCalledWith()
    expect(resetPopups).toHaveBeenCalled()
    expect(transferPendingFiles).toHaveBeenCalledTimes(transfersBeforeReset)

    clearPendingFiles.mockClear()
    handleRef.current?.resetAfterSubmit({ transferFiles: true })
    expect(transferPendingFiles).toHaveBeenCalledTimes(transfersBeforeReset + 1)
    expect(clearPendingFiles).not.toHaveBeenCalled()

    expect(
      editorOptions.editorProps.handleDOMEvents.paste({} as never, {
        clipboardData: {
          items: { length: 0 },
          getData: () => "z".repeat(1_001),
        },
        preventDefault: vi.fn(),
      } as unknown as ClipboardEvent),
    ).toBe(true)
    const afterResetFile = mocks.addPendingFiles.mock.calls.at(-1)?.[0][0] as File
    expect(afterResetFile.name).toBe("copy-1.md")
  })

  it("passes the canonical channel and DM draft scopes into the attachment hook", async () => {
    const accept = vi.fn(() => true)
    const renderer = render(createElement(Harness, acceptedProps(accept)))
    expect(mocks.useFileAttachments).toHaveBeenLastCalledWith("viewer:server/channel")

    renderer.rerender(createElement(Harness, {
      ...acceptedProps(accept),
      channel: "person",
      context: "dm",
      draftKey: "dm/person",
    }))
    expect(mocks.useFileAttachments).toHaveBeenLastCalledWith("viewer:dm/person")
  })

  it("skips long-paste names already used by pending files", async () => {
    const props = acceptedProps(() => true)
    const renderer = render(createElement(Harness, props))

    const existingFile = new File(["existing"], "copy-1.md", {
      type: "text/markdown",
    })
    pendingFiles = [
      { file: existingFile, thumbnailUrl: null, thumbnailBlob: null },
    ]
    renderer.rerender(createElement(Harness, props))

    expect(
      editorOptions.editorProps.handleDOMEvents.paste({} as never, {
        clipboardData: {
          items: { length: 0 },
          getData: () => "x".repeat(1_001),
        },
        preventDefault: vi.fn(),
      } as unknown as ClipboardEvent),
    ).toBe(true)
    const attachment = mocks.addPendingFiles.mock.calls.at(-1)?.[0][0] as File
    expect(attachment.name).toBe("copy-2.md")
  })

  it("keeps extensions and editorProps referentially stable across rerenders", async () => {
    const accept = vi.fn(() => true)
    const renderer = render(createElement(Harness, acceptedProps(accept)))
    const firstEditor = controllerView.editor
    const firstExtensions = editorOptions.extensions
    const firstEditorProps = editorOptions.editorProps
    renderer.rerender(
      createElement(Harness, {
        ...acceptedProps(accept),
        members: [
          {
            id: "member-1",
            userId: "user-1",
            name: "Ada",
            discriminator: "0001",
            avatar: "A",
            avatarVersion: 1,
            status: "online",
            sub: "Ada#0001",
            role: "member",
          },
        ],
      }),
    )
    const secondEditor = controllerView.editor
    expect(secondEditor).toBe(firstEditor)
    expect(mocks.useEditor).toHaveBeenCalledTimes(2)
    expect(mocks.composerDocumentExtensions).toHaveBeenCalledTimes(1)
    expect(mocks.composerDocumentExtensions).toHaveBeenNthCalledWith(1, {
      onJumpToQuote: expect.any(Function),
    })
    expect(editorOptions.extensions).toBe(firstExtensions)
    expect(editorOptions.editorProps).toBe(firstEditorProps)
  })

  it("keeps one live input-capability contract across coarse and hover-capable inputs", async () => {
    mocks.hoverCapable = false
    const accept = vi.fn(() => true)
    const props = acceptedProps(accept)
    const renderer = render(createElement(Harness, props))
    const stableHandleKeyDown = editorOptions.editorProps.handleKeyDown
    const key = (overrides: Partial<KeyboardEvent> = {}) => ({
      key: "Enter",
      shiftKey: false,
      isComposing: false,
      preventDefault: vi.fn(),
      ...overrides,
    }) as unknown as KeyboardEvent

    const coarseEnter = key()
    expect(stableHandleKeyDown({} as never, coarseEnter)).toBe(false)
    expect(coarseEnter.preventDefault).not.toHaveBeenCalled()
    expect(accept).not.toHaveBeenCalled()
    expect(setDomAttribute).toHaveBeenLastCalledWith("enterkeyhint", "enter")
    expect(controllerView.showSend).toBe(true)

    mocks.hoverCapable = true
    await act(async () => {
      renderer.rerender(createElement(Harness, props))
    })
    const fineShiftEnter = key({ shiftKey: true })
    expect(stableHandleKeyDown({} as never, fineShiftEnter)).toBe(false)
    expect(fineShiftEnter.preventDefault).not.toHaveBeenCalled()
    const fineEnter = key()
    expect(stableHandleKeyDown({} as never, fineEnter)).toBe(true)
    expect(fineEnter.preventDefault).toHaveBeenCalledOnce()
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(accept).toHaveBeenCalledOnce()
    expect(setDomAttribute).toHaveBeenLastCalledWith("enterkeyhint", "send")
    expect(controllerView.showSend).toBe(true)

    mocks.hoverCapable = false
    await act(async () => {
      renderer.rerender(createElement(Harness, props))
    })
    mentionPopupRef.current = { items: [{}], command: vi.fn() }
    const suggestionEnter = key()
    expect(stableHandleKeyDown({} as never, suggestionEnter)).toBe(false)
    expect(suggestionEnter.preventDefault).not.toHaveBeenCalled()
    mentionPopupRef.current = { items: [], command: null }
    const composingEnter = key({ isComposing: true })
    expect(stableHandleKeyDown({} as never, composingEnter)).toBe(false)
    expect(composingEnter.preventDefault).not.toHaveBeenCalled()
    expect(accept).toHaveBeenCalledOnce()
    expect(setDomAttribute).toHaveBeenLastCalledWith("enterkeyhint", "enter")
  })

  it("projects explicit send eligibility from text, pending files, and single-flight", async () => {
    mocks.hoverCapable = false
    editor.isEmpty = true
    let releaseFiles!: () => void
    const fileGate = new Promise<void>((resolve) => {
      releaseFiles = resolve
    })
    awaitPendingFiles.mockImplementation(async () => {
      await fileGate
      return pendingFiles
    })
    const accept = vi.fn(() => true)
    const props = acceptedProps(accept)
    const renderer = render(createElement(Harness, props))
    const view = () => controllerView
    expect(view()).toMatchObject({ showSend: true, sendDisabled: true })

    editor.isEmpty = false
    await act(async () => {
      editorOptions.onUpdate({ editor })
    })
    expect(view().sendDisabled).toBe(false)
    await act(async () => {
      view().onSend()
      view().onSend()
    })
    expect(awaitPendingFiles).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(view().sendDisabled).toBe(true))
    expect(accept).not.toHaveBeenCalled()
    await act(async () => {
      releaseFiles()
      await fileGate
      await Promise.resolve()
    })
    expect(accept).toHaveBeenCalledOnce()
    expect(view().sendDisabled).toBe(true)

    editor.isEmpty = true
    pendingFiles = [{
      file: new File(["x"], "pending.txt", { type: "text/plain" }),
      thumbnailUrl: null,
      thumbnailBlob: null,
    }]
    await act(async () => {
      renderer.rerender(createElement(Harness, props))
    })
    expect(view().sendDisabled).toBe(false)
  })

  it("updates the live placeholder overlay and aria-label without dispatching ProseMirror transactions or changing editorProps", async () => {
    editor.isEmpty = true
    const props = acceptedProps(() => true)
    const renderer = render(createElement(Harness, props))
    const firstEditor = controllerView.editor
    const firstEditorProps = editorOptions.editorProps
    expect(controllerView.placeholder).toBe("Message /general")
    expect(controllerView.showPlaceholder).toBe(true)
    expect(setDomAttribute).toHaveBeenCalledWith("aria-label", "Message /general")
    expect(editorOptions.editorProps.attributes()["aria-label"]).toBe("Message /general")
    expect(dispatch).not.toHaveBeenCalled()

    await act(async () => {
      renderer.rerender(
        createElement(Harness, { ...props, channel: "renamed-channel" }),
      )
    })
    expect(controllerView.editor).toBe(firstEditor)
    expect(controllerView.placeholder).toBe("Message /renamed-channel")
    expect(setDomAttribute).toHaveBeenLastCalledWith("aria-label", "Message /renamed-channel")
    expect(editorOptions.editorProps).toBe(firstEditorProps)
    expect(editorOptions.editorProps.attributes()["aria-label"]).toBe("Message /renamed-channel")
    expect(dispatch).not.toHaveBeenCalled()

    await act(async () => {
      renderer.rerender(
        createElement(Harness, {
          ...props,
          channel: "another-channel",
          placeholder: "Custom composer prompt",
        }),
      )
    })
    expect(controllerView.placeholder).toBe("Custom composer prompt")
    expect(setDomAttribute).toHaveBeenLastCalledWith("aria-label", "Custom composer prompt")
    expect(dispatch).not.toHaveBeenCalled()

    await act(async () => {
      editorOptions.editorProps.handleDOMEvents.compositionstart()
    })
    expect(controllerView.showPlaceholder).toBe(false)
    expect(editorOptions.editorProps).toBe(firstEditorProps)

    await act(async () => {
      editorOptions.editorProps.handleDOMEvents.compositionend()
    })
    expect(controllerView.showPlaceholder).toBe(true)

    await act(async () => {
      renderer.rerender(
        createElement(Harness, { ...props, channel: "final-channel" }),
      )
    })
    expect(controllerView.placeholder).toBe("Message /final-channel")
    expect(dispatch).not.toHaveBeenCalled()
    expect(clearContent).not.toHaveBeenCalled()
    expect(setContent).not.toHaveBeenCalled()
    expect(focus).not.toHaveBeenCalled()
    expect(mocks.clearDraft).not.toHaveBeenCalled()
    expect(mocks.writeDraft).not.toHaveBeenCalled()
  })

  it("restores valid JSON without typing, dirty, or draft-write side effects", async () => {
    const doc = { type: "doc", content: [{ type: "paragraph" }] }
    const onTyping = vi.fn()
    const onDirty = vi.fn()
    mocks.readDraft.mockReturnValue(doc)
    setContent.mockImplementation(() => {
      editorOptions.onUpdate({ editor })
    })
    await act(async () => {
      render(
        createElement(Harness, {
          ...acceptedProps(() => true),
          onTyping,
          onDirty,
        }),
      )
    })
    expect(mocks.readDraft).toHaveBeenCalledWith("viewer:server/channel")
    expect(setContent).toHaveBeenCalledWith(doc, {
      emitUpdate: false,
      errorOnInvalidContent: true,
    })
    expect(onTyping).not.toHaveBeenCalled()
    expect(mocks.writeDraft).not.toHaveBeenCalled()
    expect(mocks.clearDraft).not.toHaveBeenCalled()
  })

  it("clears only a corrupt draft and always releases the restoring guard", async () => {
    const onTyping = vi.fn()
    mocks.readDraft.mockReturnValue({ type: "broken" })
    setContent.mockImplementation(() => {
      throw new Error("invalid content")
    })
    await act(async () => {
      render(
        createElement(Harness, {
          ...acceptedProps(() => true),
          onTyping,
        }),
      )
    })
    expect(mocks.clearDraft).toHaveBeenCalledTimes(1)
    expect(mocks.clearDraft).toHaveBeenCalledWith("viewer:server/channel")

    await act(async () => {
      editorOptions.onUpdate({ editor })
    })
    expect(onTyping).toHaveBeenCalledOnce()
    expect(mocks.writeDraft).toHaveBeenCalledWith("viewer:server/channel", {
      type: "doc",
    })
  })

  it("runs leading-edge typing and dirty transitions only from onUpdate", async () => {
    vi.useFakeTimers()
    editor.isEmpty = true
    const onTyping = vi.fn()
    const onDirty = vi.fn()
    let renderer!: ReturnType<typeof render>
    await act(async () => {
      renderer = render(
        createElement(Harness, {
          ...acceptedProps(() => true),
          onTyping,
          onDirty,
        }),
      )
    })
    expect(onTyping).not.toHaveBeenCalled()
    expect(onDirty).not.toHaveBeenCalled()

    editor.isEmpty = false
    await act(async () => {
      editorOptions.onUpdate({ editor })
      editorOptions.onUpdate({ editor })
    })
    expect(onTyping).toHaveBeenCalledOnce()
    expect(onDirty).toHaveBeenCalledTimes(1)
    expect(onDirty).toHaveBeenLastCalledWith(true)
    expect(mocks.writeDraft).toHaveBeenLastCalledWith("viewer:server/channel", {
      type: "doc",
    })

    editor.isEmpty = true
    await act(async () => {
      editorOptions.onUpdate({ editor })
    })
    expect(onTyping).toHaveBeenCalledOnce()
    expect(onDirty).toHaveBeenLastCalledWith(false)
    expect(mocks.writeDraft).toHaveBeenLastCalledWith("viewer:server/channel", null)

    await act(async () => {
      vi.advanceTimersByTime(3_000)
    })
    editor.isEmpty = false
    await act(async () => {
      editorOptions.onUpdate({ editor })
    })
    expect(onTyping).toHaveBeenCalledTimes(2)
    expect(onDirty.mock.calls.map(([value]) => value)).toEqual([
      true,
      false,
      true,
    ])
    await act(async () => renderer.unmount())
    await act(async () => { vi.advanceTimersByTime(3_000) })
    expect(onTyping).toHaveBeenCalledTimes(2)
  })

  it("resets the leading-edge typing timer only after an accepted send", async () => {
    vi.useFakeTimers()
    const onTyping = vi.fn()
    const reject = vi.fn(() => false)
    let renderer!: ReturnType<typeof render>
    await act(async () => {
      renderer = render(createElement(Harness, {
        ...acceptedProps(reject),
        onTyping,
      }))
    })

    await act(async () => {
      editorOptions.onUpdate({ editor })
    })
    expect(onTyping).toHaveBeenCalledOnce()

    await enter()
    await act(async () => {
      editorOptions.onUpdate({ editor })
    })
    expect(onTyping).toHaveBeenCalledOnce()
    await act(async () => {
      vi.advanceTimersByTime(3_000)
    })

    const accept = vi.fn(() => true)
    clearContent.mockImplementationOnce(() => {
      editorOptions.onUpdate({ editor })
    })
    await act(async () => {
      renderer.rerender(createElement(Harness, {
        ...acceptedProps(accept),
        onTyping,
      }))
    })
    await enter()
    expect(onTyping).toHaveBeenCalledOnce()

    await act(async () => {
      editorOptions.onUpdate({ editor })
    })
    expect(onTyping).toHaveBeenCalledTimes(2)
  })

  it("skips all draft restore and chat focus effects in forum mode", async () => {
    const props: ComposerProps = {
      channel: "forum",
      context: "channel",
      members: [],
      sendContract: "deferred",
      mode: "forumThreadBody",
      onDeferredSubmit: vi.fn(),
      autoFocus: true,
      draftKey: "ignored/forum",
    }
    let renderer!: ReturnType<typeof render>
    await act(async () => {
      renderer = render(createElement(Harness, props))
    })
    expect(mocks.readDraft).not.toHaveBeenCalled()
    expect(focus).not.toHaveBeenCalled()
    await act(async () => {
      renderer.rerender(
        createElement(Harness, {
          ...props,
          replyingTo: { authorName: "Ada", text: "First target" },
        }),
      )
    })
    expect(focus).not.toHaveBeenCalled()
  })

  it("leaves a focused persistent rail item in charge when a conversation mounts", async () => {
    editor.isFocused = false
    const rail = document.createElement("div")
    rail.setAttribute("data-testid", "community-server-rail-scroll")
    const button = document.createElement("button")
    rail.appendChild(button)
    document.body.appendChild(rail)
    button.focus()
    let renderer!: ReturnType<typeof render>
    try {
      await act(async () => {
        renderer = render(createElement(Harness, {
          ...acceptedProps(vi.fn(() => true)),
          autoFocus: true,
        }))
      })
      expect(document.activeElement).toBe(button)
      expect(viewFocus).not.toHaveBeenCalled()
      expect(focus).not.toHaveBeenCalled()
      button.blur()
      await act(async () => {
        renderer.rerender(createElement(Harness, {
          ...acceptedProps(vi.fn(() => true)),
          channel: "random",
          autoFocus: true,
        }))
      })
      await waitFor(() => {
        expect(viewFocus).toHaveBeenCalledOnce()
      })
      expect(dispatch).toHaveBeenCalledWith({ selection: { from: 10, to: 10 } })
      expect(focus).not.toHaveBeenCalled()
    } finally {
      rail.remove()
    }
  })

  it("preserves autofocus, reply edge, drop, dropdown, upload, and emoji timing", async () => {
    editor.isFocused = false
    const accept = vi.fn(() => true)
    let renderer!: ReturnType<typeof render>
    await act(async () => {
      renderer = render(
        createElement(Harness, {
          ...acceptedProps(accept),
          autoFocus: true,
        }),
      )
    })
    await waitFor(() => {
      expect(viewFocus).toHaveBeenCalledOnce()
    })
    expect(dispatch).toHaveBeenCalledWith({ selection: { from: 10, to: 10 } })
    expect(focus).not.toHaveBeenCalled()
    viewFocus.mockClear()
    dispatch.mockClear()

    await act(async () => {
      renderer.rerender(
        createElement(Harness, {
          ...acceptedProps(accept),
          autoFocus: true,
          members: [],
        }),
      )
    })
    expect(viewFocus).not.toHaveBeenCalled()
    expect(focus).not.toHaveBeenCalled()
    await act(async () => {
      renderer.rerender(
        createElement(Harness, {
          ...acceptedProps(accept),
          channel: "random",
          draftKey: "server/random",
          autoFocus: true,
        }),
      )
    })
    await waitFor(() => {
      expect(viewFocus).toHaveBeenCalledTimes(1)
    })
    expect(dispatch).toHaveBeenCalledWith({ selection: { from: 10, to: 10 } })
    expect(focus).not.toHaveBeenCalled()

    focus.mockClear()
    await act(async () => {
      renderer.rerender(
        createElement(Harness, {
          ...acceptedProps(accept),
          channel: "random",
          draftKey: "server/random",
          replyingTo: { authorName: "Ada", text: "First target" },
        }),
      )
    })
    expect(focus).toHaveBeenCalledTimes(1)
    expect(focus).toHaveBeenLastCalledWith("end")
    await act(async () => {
      renderer.rerender(
        createElement(Harness, {
          ...acceptedProps(accept),
          channel: "random",
          draftKey: "server/random",
          replyingTo: { authorName: "Grace", text: "Second target" },
        }),
      )
    })
    expect(focus).toHaveBeenCalledTimes(2)
    expect(focus).toHaveBeenLastCalledWith("end")
    await act(async () => {
      renderer.rerender(
        createElement(Harness, {
          ...acceptedProps(accept),
          channel: "random",
          draftKey: "server/random",
        }),
      )
    })
    await act(async () => {
      renderer.rerender(
        createElement(Harness, {
          ...acceptedProps(accept),
          channel: "random",
          draftKey: "server/random",
          replyingTo: { authorName: "Ada", text: "First target" },
        }),
      )
    })
    expect(focus).toHaveBeenCalledTimes(3)

    const view = controllerView
    focus.mockClear()
    await act(async () => view.onDrop({ type: "drop", dataTransfer: { files: [new File(["x"], "drop.txt")] } } as unknown as Parameters<typeof view.onDrop>[0]))
    expect(handleDropRaw).toHaveBeenCalledOnce()
    expect(focus).toHaveBeenCalledWith()
    expect(handleDropRaw.mock.invocationCallOrder[0]).toBeLessThan(
      focus.mock.invocationCallOrder[0],
    )

    focus.mockClear()
    view.onUploadFile()
    expect(filePickerClick).toHaveBeenCalledOnce()
    expect(focus).not.toHaveBeenCalled()
  })

  it("uses the same single-flight gate for submitNow and checks editor plus files", async () => {
    let releaseFiles!: () => void
    const fileGate = new Promise<void>((resolve) => {
      releaseFiles = resolve
    })
    awaitPendingFiles.mockImplementation(async () => {
      await fileGate
      return pendingFiles
    })
    const accept = vi.fn(() => true)
    const handleRef = createRef<ComposerHandle>()
    let renderer!: ReturnType<typeof render>
    await act(async () => {
      renderer = render(
        createElement(Harness, { ...acceptedProps(accept), ref: handleRef }),
      )
    })
    handleRef.current?.submitNow()
    handleRef.current?.submitNow()
    await vi.waitFor(() => expect(awaitPendingFiles).toHaveBeenCalledOnce())
    expect(accept).not.toHaveBeenCalled()
    await act(async () => {
      releaseFiles()
      await fileGate
      await Promise.resolve()
    })
    expect(accept).toHaveBeenCalledOnce()

    editor.isEmpty = true
    pendingFiles = []
    await act(async () => {
      renderer.rerender(
        createElement(Harness, { ...acceptedProps(accept), ref: handleRef }),
      )
    })
    expect(handleRef.current?.isEmpty()).toBe(true)

    pendingFiles = [
      {
        file: new File(["x"], "pending.txt", { type: "text/plain" }),
        thumbnailUrl: null,
        thumbnailBlob: null,
      },
    ]
    await act(async () => {
      renderer.rerender(
        createElement(Harness, { ...acceptedProps(accept), ref: handleRef }),
      )
    })
    expect(handleRef.current?.isEmpty()).toBe(false)

    pendingFiles = []
    editor.isEmpty = false
    await act(async () => {
      renderer.rerender(
        createElement(Harness, { ...acceptedProps(accept), ref: handleRef }),
      )
    })
    expect(handleRef.current?.isEmpty()).toBe(false)
  })

  it("preserves the full key priority matrix and text parser pipeline", async () => {
    const accept = vi.fn(() => true)
    let renderer!: ReturnType<typeof render>
    await act(async () => {
      renderer = render(
        createElement(Harness, acceptedProps(accept)),
      )
    })
    const key = (
      overrides: Partial<KeyboardEvent> = {},
    ): KeyboardEvent =>
      ({
        key: "Enter",
        shiftKey: false,
        isComposing: false,
        preventDefault: vi.fn(),
        ...overrides,
      }) as unknown as KeyboardEvent

    const editorView = { identity: "real-view" }
    channelRefPopupRef.current = { items: [{}], command: vi.fn() }
    expect(editorOptions.editorProps.handleKeyDown(editorView, key())).toBe(
      false,
    )
    expect(mocks.normalizeHardBreak).not.toHaveBeenCalled()
    expect(accept).not.toHaveBeenCalled()
    channelRefPopupRef.current = { items: [], command: null }

    mentionPopupRef.current = { items: [{}], command: vi.fn() }
    expect(editorOptions.editorProps.handleKeyDown(editorView, key())).toBe(
      false,
    )
    expect(mocks.normalizeHardBreak).not.toHaveBeenCalled()
    mentionPopupRef.current = { items: [], command: null }

    mocks.normalizeHardBreak.mockReturnValueOnce(true)
    const softBreak = key({ shiftKey: true })
    expect(
      editorOptions.editorProps.handleKeyDown(
        editorView,
        softBreak,
      ),
    ).toBe(true)
    expect(mocks.normalizeHardBreak).toHaveBeenCalledWith(editorView, softBreak)
    mocks.normalizeHardBreak.mockClear()

    expect(
      editorOptions.editorProps.handleKeyDown(
        editorView,
        key({ isComposing: true }),
      ),
    ).toBe(false)
    expect(mocks.normalizeHardBreak).not.toHaveBeenCalled()
    expect(accept).not.toHaveBeenCalled()

    const forumProps: ComposerProps = {
      channel: "forum",
      context: "channel",
      members: [],
      sendContract: "deferred",
      mode: "forumThreadBody",
      onDeferredSubmit: vi.fn(),
    }
    await act(async () => {
      renderer.rerender(createElement(Harness, forumProps))
    })
    const forumSubmit = forumProps.onDeferredSubmit
    expect(editorOptions.editorProps.handleKeyDown({} as never, key())).toBe(
      false,
    )
    expect(
      editorOptions.editorProps.handleKeyDown(
        {} as never,
        key({ shiftKey: true, isComposing: true }),
      ),
    ).toBe(false)
    expect(forumSubmit).not.toHaveBeenCalled()

    const dom = { nodeName: "DIV" }
    const slice = { openStart: 1, openEnd: 1 }
    const schema = { name: "schema" }
    const context = { doc: { type: { schema } } }
    mocks.buildPasteDom.mockReturnValue(dom)
    mocks.parseSlice.mockReturnValue(slice)
    vi.stubGlobal("document", { body: {} })
    expect(
      editorOptions.editorProps.clipboardTextParser(
        "first\nsecond\n\nthird",
        context as never,
      ),
    ).toBe(slice)
    expect(mocks.buildPasteDom).toHaveBeenCalledWith(
      "first\nsecond\n\nthird",
      document,
    )
    expect(mocks.fromSchema).toHaveBeenCalledWith(schema)
    expect(mocks.parseSlice).toHaveBeenCalledWith(dom, {
      preserveWhitespace: true,
      context,
    })
  })

  it("uses live editor focus and retires suggestions on public blur/destroy", () => {
    render(createElement(Harness, acceptedProps(vi.fn(() => true))))
    const eligible = () => mocks.useSuggestions.mock.lastCall![0].canSuggest(editor)
    expect(eligible()).toBe(true)
    editor.isFocused = false
    expect(eligible()).toBe(false)
    act(() => editorOptions.onBlur({ editor }))
    expect(resetPopups).toHaveBeenLastCalledWith(editor)
    editor.isFocused = true
    expect(eligible()).toBe(true)
    act(() => destroyCallback())
    expect(resetPopups).toHaveBeenLastCalledWith(editor, false)
    expect(eligible()).toBe(false)
  })

  it("restores suppression through nested focus calls and thrown commands", () => {
    const handle = createRef<ComposerHandle>()
    render(createElement(Harness, { ...acceptedProps(vi.fn(() => true)), ref: handle }))
    const eligible = () => mocks.useSuggestions.mock.lastCall![0].canSuggest(editor)
    focus.mockImplementationOnce(() => {
      expect(eligible()).toBe(false)
      expect(() => handle.current!.focusEditor()).toThrow("focus failure")
      expect(eligible()).toBe(false)
    }).mockImplementationOnce(() => {
      expect(eligible()).toBe(false)
      throw new Error("focus failure")
    })
    act(() => handle.current!.focusEditor())
    expect(eligible()).toBe(true)
  })

  it("suppresses suggestion eligibility while restoring draft without suppressing later edits", () => {
    mocks.readDraft.mockReturnValue({ type: "doc" })
    setContent.mockImplementation(() => expect(mocks.useSuggestions.mock.lastCall![0].canSuggest(editor)).toBe(false))
    render(createElement(Harness, acceptedProps(vi.fn(() => true))))
    expect(setContent).toHaveBeenCalledOnce()
    expect(resetPopups).toHaveBeenCalledWith(editor)
    expect(mocks.useSuggestions.mock.lastCall![0].canSuggest(editor)).toBe(true)
  })

  it("ignores a delayed destroy callback from the previous editor", () => {
    const options = acceptedProps(vi.fn(() => true))
    const renderer = render(createElement(Harness, options))
    const oldDestroy = destroyCallback
    editor = { ...editor, view: { ...editor.view } }
    renderer.rerender(createElement(Harness, options))
    resetPopups.mockClear()
    act(() => oldDestroy())
    expect(resetPopups).not.toHaveBeenCalled()
    expect(mocks.useSuggestions.mock.lastCall![0].canSuggest(editor)).toBe(true)
  })

  it("clears the typing timer when activity is lost so reactivation can emit typing immediately", async () => {
    vi.useFakeTimers()
    const onTyping = vi.fn()
    const node = (active: boolean) => createElement(
      ConversationActivityContext.Provider,
      { value: active },
      createElement(Harness, { ...acceptedProps(() => true), onTyping }),
    )
    const view = render(node(true))
    await act(async () => {
      editorOptions.onUpdate({ editor })
    })
    expect(onTyping).toHaveBeenCalledTimes(1)

    view.rerender(node(false))
    view.rerender(node(true))
    await act(async () => {
      editorOptions.onUpdate({ editor })
    })
    expect(onTyping).toHaveBeenCalledTimes(2)
    view.unmount()
  })

  it.each(["meme", "upload", "file", "drop", "paste", "remove", "cancel", "send", "drag-enter", "drag-over"] as const)("rejects a retained %s input callback after activity is lost", async kind => {
    const accept = vi.fn(() => true), cancel = vi.fn()
    const node = (active: boolean) => createElement(ConversationActivityContext.Provider, { value: active },
      createElement(Harness, { ...acceptedProps(accept), enableMemes: true, onCancelReply: cancel }))
    const view = render(node(true))
    const retained = controllerView
    const attachment = mocks.useFileAttachments.mock.results.at(-1)!.value
    view.rerender(node(false))
    vi.clearAllMocks()
    const event = { preventDefault: vi.fn(), stopPropagation: vi.fn(), currentTarget: { value: "picked" },
      clipboardData: { items: [], getData: () => "paste" } }
    await act(async () => {
      if (kind === "meme") retained.onSelectMeme?.({
        id: "m1", attachmentId: "a1", sourceHash: "h1",
        contentType: "image/webp", size: 100, width: 120, height: 120,
        url: "/api/a1", thumbnailUrl: null, displayMode: "sticker",
        lastUsedAt: null, createdAt: 1765792800000,
      })
      if (kind === "upload") retained.onUploadFile()
      if (kind === "file") retained.onFileSelect(event as unknown as Parameters<typeof retained.onFileSelect>[0])
      if (kind === "drop") retained.onDrop(event as unknown as Parameters<typeof retained.onDrop>[0])
      if (kind === "paste") editorOptions.editorProps.handleDOMEvents.paste({}, event as unknown as ClipboardEvent)
      if (kind === "remove") retained.removePendingFile(0)
      if (kind === "cancel") retained.onCancelReply?.()
      if (kind === "send") retained.onSend()
      if (kind === "drag-enter") retained.onDragEnter(event as unknown as Parameters<typeof retained.onDragEnter>[0])
      if (kind === "drag-over") retained.onDragOver(event as unknown as Parameters<typeof retained.onDragOver>[0])
    })
    expect(accept).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
    expect(insertContent).not.toHaveBeenCalled()
    expect(filePickerClick).not.toHaveBeenCalled()
    expect(handleDropRaw).not.toHaveBeenCalled()
    expect(attachment.handleFileSelect).not.toHaveBeenCalled()
    expect(attachment.removePendingFile).not.toHaveBeenCalled()
    expect(attachment.handleDragEnter).not.toHaveBeenCalled()
    expect(attachment.handleDragOver).not.toHaveBeenCalled()
    expect(mocks.addPendingFiles).not.toHaveBeenCalled()
    expect(mocks.preservePlainTextPaste).not.toHaveBeenCalled()
    expect(mocks.clearDraft).not.toHaveBeenCalled()
    expect(controllerView.sendDisabled).toBe(true)
    view.rerender(node(true))
    expect(editor.setEditable).toHaveBeenLastCalledWith(true, false)
    view.unmount()
  })

  it.each(["upload", "file", "drop", "remove", "drag-enter", "drag-over"] as const)("delegates retained %s attachment input before and after reactivation", async kind => {
    const accept = vi.fn(() => true)
    const node = (active: boolean) => createElement(ConversationActivityContext.Provider, { value: active },
      createElement(Harness, acceptedProps(accept)))
    const view = render(node(true))
    const retained = controllerView
    const attachment = mocks.useFileAttachments.mock.results.at(-1)!.value
    const raw = { upload: filePickerClick, file: attachment.handleFileSelect, drop: handleDropRaw,
      remove: attachment.removePendingFile, "drag-enter": attachment.handleDragEnter, "drag-over": attachment.handleDragOver }[kind]
    for (const active of [true, false, true]) {
      view.rerender(node(active))
      vi.clearAllMocks()
      const event = { preventDefault: vi.fn(), stopPropagation: vi.fn(), currentTarget: { value: "picked" }, dataTransfer: { files: [new File(["x"], "drop.txt")], types: ["Files"] } }
      await act(async () => {
        if (kind === "upload") retained.onUploadFile()
        if (kind === "file") retained.onFileSelect(event as unknown as Parameters<typeof retained.onFileSelect>[0])
        if (kind === "drop") retained.onDrop(event as unknown as Parameters<typeof retained.onDrop>[0])
        if (kind === "remove") retained.removePendingFile(0)
        if (kind === "drag-enter") retained.onDragEnter(event as unknown as Parameters<typeof retained.onDragEnter>[0])
        if (kind === "drag-over") retained.onDragOver(event as unknown as Parameters<typeof retained.onDragOver>[0])
      })
      expect(raw).toHaveBeenCalledTimes(active ? 1 : 0)
      expect(editor.commands.focus).toHaveBeenCalledTimes(active && kind === "drop" ? 1 : 0)
      if (active && kind === "drop") {
        expect(handleDropRaw.mock.invocationCallOrder[0]).toBeLessThan(editor.commands.focus.mock.invocationCallOrder[0])
      }
      if (active && ["file", "drop", "drag-enter", "drag-over"].includes(kind)) expect(raw).toHaveBeenCalledWith(event)
      if (active && kind === "remove") expect(raw).toHaveBeenCalledWith(0)
      if (!active && kind === "file") expect(event.currentTarget.value).toBe("")
      if (!active && ["drop", "drag-enter", "drag-over"].includes(kind)) {
        expect(event.preventDefault).toHaveBeenCalledOnce()
        expect(event.stopPropagation).toHaveBeenCalledOnce()
      }
      expect(accept).not.toHaveBeenCalled()
      expect(mocks.clearDraft).not.toHaveBeenCalled()
    }
    view.unmount()
  })

  it("retains drag-leave cleanup while attachment input is inactive", () => {
    const node = (active: boolean) => createElement(ConversationActivityContext.Provider, { value: active },
      createElement(Harness, acceptedProps(vi.fn(() => true))))
    const view = render(node(true))
    const retained = controllerView
    const attachment = mocks.useFileAttachments.mock.results.at(-1)!.value
    for (const active of [true, false, true]) {
      view.rerender(node(active))
      vi.clearAllMocks()
      const event = { relatedTarget: null }
      act(() => retained.onDragLeave(event as unknown as Parameters<typeof retained.onDragLeave>[0]))
      expect(attachment.handleDragLeave).toHaveBeenCalledExactlyOnceWith(event)
      expect(editor.commands.focus).not.toHaveBeenCalled()
      expect(mocks.addPendingFiles).not.toHaveBeenCalled()
    }
    view.unmount()
  })

  it("skips redundant setEditable, DOM attribute writes, and clearContent when editor already matches", () => {
    const attrs = new Map<string, string>([
      ["aria-label", "Message /general"],
      ["enterkeyhint", "send"],
    ])
    const setAttribute = vi.fn((name: string, value: string) => {
      attrs.set(name, value)
    })
    const getAttribute = vi.fn((name: string) => attrs.get(name) ?? null)
    const customEditor = {
      ...editor,
      isEditable: true,
      isEmpty: true,
      view: {
        ...editor.view,
        dom: { setAttribute, getAttribute },
      },
    }
    editor = customEditor as typeof editor

    const baseProps = acceptedProps(vi.fn(() => true))
    const view = render(createElement(Harness, { ...baseProps, draftKey: "srv/ch-a" }))
    expect(editorOptions.editable).toBe(true)
    expect(editor.setEditable).not.toHaveBeenCalled()
    expect(setAttribute).not.toHaveBeenCalled()

    view.rerender(createElement(Harness, { ...baseProps, draftKey: "srv/ch-b" }))
    expect(clearContent).not.toHaveBeenCalled()
    view.unmount()
  })

  it("restoreDraft restores text and attachments (including attachment-only) into an empty composer without clobbering existing content", () => {
    editor.isEmpty = true
    const ref = createRef<ComposerHandle>()
    const view = render(createElement(Harness, { ...acceptedProps(vi.fn(() => true)), ref }))

    const file = new File(["hello"], "note.txt", { type: "text/plain" })
    const attachments = [{ file }]

    act(() => {
      ref.current?.restoreDraft("Line 1\nLine 2", attachments)
    })
    expect(setContent).toHaveBeenCalledTimes(1)
    expect(restorePendingFiles).toHaveBeenCalledWith(attachments)

    // Attachment-only restore skips setContent while still restoring attachments
    setContent.mockClear()
    restorePendingFiles.mockClear()
    act(() => {
      ref.current?.restoreDraft("", attachments)
    })
    expect(setContent).not.toHaveBeenCalled()
    expect(restorePendingFiles).toHaveBeenCalledWith(attachments)

    // Non-empty composer is never clobbered
    restorePendingFiles.mockClear()
    editor.isEmpty = false
    act(() => {
      ref.current?.restoreDraft("Should not overwrite", attachments)
    })
    expect(setContent).not.toHaveBeenCalled()
    expect(restorePendingFiles).not.toHaveBeenCalled()
    view.unmount()
  })

  it("selectMeme uses thumbnailUrl + hasThumbnail for static JPEG personal stickers and keeps full url for PNG personal stickers", () => {
    const accept = vi.fn(() => true)
    const view = render(createElement(Harness, { ...acceptedProps(accept), enableMemes: true }))

    act(() => {
      controllerView.onSelectMeme?.({
        id: "m_jpg", attachmentId: "att_jpg", sourceHash: "h_jpg",
        contentType: "image/jpeg", size: 950_000, width: 1024, height: 768,
        url: "/api/community/channels/memes/attachments/att_jpg",
        thumbnailUrl: "/api/community/channels/memes/attachments/att_jpg/thumbnail",
        displayMode: "sticker", lastUsedAt: null, createdAt: 1765792800000,
      })
    })
    expect(accept).toHaveBeenLastCalledWith("", [
      expect.objectContaining({
        previewObjectUrl: "/api/community/channels/memes/attachments/att_jpg/thumbnail",
        existingAttachmentId: "att_jpg",
        hasThumbnail: true,
        displayMode: "sticker",
      }),
    ])

    act(() => {
      controllerView.onSelectMeme?.({
        id: "m_png", attachmentId: "att_png", sourceHash: "h_png",
        contentType: "image/png", size: 500_000, width: 512, height: 512,
        url: "/api/community/channels/memes/attachments/att_png",
        thumbnailUrl: "/api/community/channels/memes/attachments/att_png/thumbnail",
        displayMode: "sticker", lastUsedAt: null, createdAt: 1765792800000,
      })
    })
    expect(accept).toHaveBeenLastCalledWith("", [
      expect.objectContaining({
        previewObjectUrl: "/api/community/channels/memes/attachments/att_png",
        existingAttachmentId: "att_png",
        hasThumbnail: true,
        displayMode: "sticker",
      }),
    ])
    view.unmount()
  })

  it("enables editability immediately on mobile channel entry without any setTimeout delay", () => {
    const origInnerWidth = window.innerWidth
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 })
    editor.options = { editable: false }
    try {
      const view = render(createElement(Harness, acceptedProps(vi.fn(() => true))))
      expect(editor.setEditable).toHaveBeenCalledWith(true, false)
      view.unmount()
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origInnerWidth })
    }
  })

  it("keeps Composer scopeVersion stable when dm-contacts members hydrate mid-send and forwards nonQuoteMarkdown when quotes differ", async () => {
    let releaseFiles: (() => void) | null = null
    awaitPendingFiles.mockImplementation(() => new Promise<readonly unknown[]>((resolve) => {
      releaseFiles = () => resolve([])
    }))
    mocks.serializeDocument
      .mockReturnValueOnce("[[> @Evan You#6524 said hi]]\nAgreed!")
      .mockReturnValueOnce("Agreed!")

    const accept = vi.fn(() => true)
    const baseProps = {
      ...acceptedProps(accept),
      channel: "Alli",
      context: "dm-contacts" as const,
      draftKey: "dm/dm_alli",
      members: [],
    }
    const view = render(createElement(Harness, baseProps))
    act(() => { controllerView.onSend() })

    // Hydrating 1:1 DM contacts while send awaits files must not bump scopeVersion or drop send
    view.rerender(createElement(Harness, {
      ...baseProps,
      members: [{
        id: "u_evan",
        userId: "u_evan",
        name: "Evan You",
        discriminator: "6524",
        avatar: "E",
        avatarVersion: 0,
        status: "online",
        sub: "",
        role: "member",
      }],
    }))
    await act(async () => { releaseFiles?.() })

    expect(accept).toHaveBeenCalledWith(
      "[[> @Evan You#6524 said hi]]\nAgreed!",
      undefined,
      "everyone",
      { nonQuoteMarkdown: "Agreed!" },
    )
    view.unmount()
  })

  it("passes injectCSS: false to useEditor so unmounting the composer never triggers full-document style invalidation", () => {
    const view = render(createElement(Harness, acceptedProps(vi.fn(() => true))))
    expect(mocks.useEditor).toHaveBeenCalledWith(expect.objectContaining({
      immediatelyRender: false,
      injectCSS: false,
    }))
    view.unmount()
  })

  it("applies prefilled drafts to an already-mounted keep-alive DM composer", () => {
    const view = render(
      createElement(
        ConversationActivityContext.Provider,
        { value: false },
        createElement(Harness, { ...acceptedProps(vi.fn(() => true)), draftKey: "dm/dm_keepalive" }),
      ),
    )
    setContent.mockClear()

    act(() => {
      prefillComposerDraft("viewer:dm/dm_keepalive", "Set up a daily standup digest.")
    })

    expect(setContent).toHaveBeenCalledWith(
      {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "Set up a daily standup digest." }] }],
      },
      { emitUpdate: false, errorOnInvalidContent: true },
    )
    view.unmount()
  })

  it("triggers 0 renders and 0 draft writes during IME, flushing on compositionend/blur/deactivation", async () => {
    const onRender = vi.fn()
    const CountingHarness = forwardRef<ComposerHandle, ComposerProps>(function CountingHarness(props, ref) {
      onRender()
      controllerView = useComposerController(props, ref)
      return null
    })
    CountingHarness.displayName = "CountingHarness"
    const onDirty = vi.fn()
    const onDraftChange = vi.fn()
    let docEmpty = false
    const getJSON = vi.fn(() => ({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "\u4f60\u597d" }] }],
    }))
    const mockEditor: TestEditor = {
      state: {
        tr: {},
        selection: { from: 0, to: 0 },
        doc: {
          content: { size: 2 },
          isEmpty: () => docEmpty,
          textBetween: vi.fn(() => ""),
        },
      },
      view: {
        composing: false,
        dispatch: vi.fn(),
        dom: {
          getAttribute: vi.fn(() => null),
          setAttribute: vi.fn(),
          contains: vi.fn(() => false),
          blur: vi.fn(),
        },
      },
      isDestroyed: false,
      isFocused: true,
      isEmpty: false,
      options: { editable: true },
      getText: vi.fn(() => ""),
      getJSON,
      on: vi.fn(),
      off: vi.fn(),
      setEditable: vi.fn(),
      commands: {
        focus: vi.fn(),
        blur: vi.fn(),
        clearContent: vi.fn(),
        setContent: vi.fn(),
        liftEmptyBlock: vi.fn(),
        splitListItem: vi.fn(),
        undoInputRule: vi.fn(),
      },
      chain: vi.fn(),
    }
    mocks.useEditor.mockImplementation((opts: EditorOptions) => {
      editorOptions = opts
      return mockEditor
    })
    const view = render(
      createElement(
        ConversationActivityContext.Provider,
        { value: true },
        createElement(CountingHarness, {
          ...acceptedProps(vi.fn(() => true)),
          draftKey: "channel/c-ime",
          onDirty,
          onDraftChange,
        }),
      ),
    )
    await act(async () => { editorOptions.onCreate?.({ editor: mockEditor }) })
    const baselineRenders = onRender.mock.calls.length
    getJSON.mockClear()
    mocks.writeDraft.mockClear()
    onDraftChange.mockClear()

    // 10 consecutive composition rounds on non-empty draft -> 0 re-renders, 0 getJSON/draft writes during composition.
    for (let round = 0; round < 10; round++) {
      await act(async () => {
        editorOptions.editorProps.handleDOMEvents.compositionstart()
        mockEditor.view.composing = true
        for (let key = 0; key < 5; key++) {
          editorOptions.onUpdate({ editor: mockEditor })
        }
      })
      expect(onRender).toHaveBeenCalledTimes(baselineRenders)
      expect(getJSON).not.toHaveBeenCalled()
      expect(mocks.writeDraft).not.toHaveBeenCalled()
      expect(onDraftChange).not.toHaveBeenCalled()

      await act(async () => {
        mockEditor.view.composing = false
        editorOptions.editorProps.handleDOMEvents.compositionend()
      })
      expect(onRender).toHaveBeenCalledTimes(baselineRenders)
      expect(getJSON).toHaveBeenCalledTimes(1)
      expect(mocks.writeDraft).toHaveBeenCalledTimes(1)
      expect(onDraftChange).toHaveBeenCalledTimes(1)
      getJSON.mockClear()
      mocks.writeDraft.mockClear()
      onDraftChange.mockClear()
    }

    // Abrupt blur mid-composition flushes pending draft cleanly with zero loss.
    await act(async () => {
      editorOptions.editorProps.handleDOMEvents.compositionstart()
      mockEditor.view.composing = true
      editorOptions.onUpdate({ editor: mockEditor })
      mockEditor.view.composing = false
      editorOptions.onBlur?.({ editor: mockEditor })
    })
    expect(getJSON).toHaveBeenCalledTimes(1)
    expect(mocks.writeDraft).toHaveBeenCalledTimes(1)

    // Keep-alive deactivation (active: false) mid-composition flushes pending draft with zero loss.
    getJSON.mockClear()
    mocks.writeDraft.mockClear()
    onDraftChange.mockClear()
    await act(async () => {
      editorOptions.editorProps.handleDOMEvents.compositionstart()
      mockEditor.view.composing = true
      editorOptions.onUpdate({ editor: mockEditor })
    })
    expect(getJSON).not.toHaveBeenCalled()
    await act(async () => {
      mockEditor.view.composing = false
      view.rerender(
        createElement(
          ConversationActivityContext.Provider,
          { value: false },
          createElement(CountingHarness, {
            ...acceptedProps(vi.fn(() => true)),
            draftKey: "channel/c-ime",
            onDirty,
            onDraftChange,
          }),
        ),
      )
    })
    expect(getJSON).toHaveBeenCalledTimes(1)
    expect(mocks.writeDraft).toHaveBeenCalledTimes(1)
    await act(async () => {
      view.rerender(
        createElement(
          ConversationActivityContext.Provider,
          { value: true },
          createElement(CountingHarness, {
            ...acceptedProps(vi.fn(() => true)),
            draftKey: "channel/c-ime",
            onDirty,
            onDraftChange,
          }),
        ),
      )
    })

    // Empty composer: composition hides placeholder, commit updates sendable state cleanly.
    docEmpty = true
    await act(async () => { editorOptions.onUpdate({ editor: mockEditor }) })
    expect(controllerView.showPlaceholder).toBe(true)
    expect(controllerView.sendDisabled).toBe(true)
    await act(async () => {
      editorOptions.editorProps.handleDOMEvents.compositionstart()
      mockEditor.view.composing = true
      docEmpty = false
      editorOptions.onUpdate({ editor: mockEditor })
    })
    expect(controllerView.showPlaceholder).toBe(false)
    await act(async () => {
      mockEditor.view.composing = false
      editorOptions.editorProps.handleDOMEvents.compositionend()
    })
    expect(controllerView.sendDisabled).toBe(false)
    view.unmount()
  })

  it("reconciles stuck composing state on input, beforeinput, keydown, compositioncancel, and send flush", async () => {
    const onAcceptSend = vi.fn(() => true)
    const onDraftChange = vi.fn()
    const onDirty = vi.fn()
    let docEmpty = true
    const forceFlush = vi.fn(() => {
      docEmpty = false
    })
    const fallbackFlush = vi.fn(() => {
      docEmpty = false
    })
    const mockEditor: TestEditor = {
      ...editor,
      isEmpty: false,
      getText: vi.fn(() => "dictated text"),
      getJSON: vi.fn(() => ({ type: "doc", content: [{ type: "paragraph" }] })),
      state: {
        ...editor.state,
        doc: {
          ...editor.state.doc,
          isEmpty: () => docEmpty,
        },
      },
      view: {
        ...editor.view,
        composing: false,
        domObserver: { forceFlush },
      } as TestEditor["view"],
    }
    mocks.useEditor.mockImplementation((opts: EditorOptions) => {
      editorOptions = opts
      return mockEditor
    })
    const view = render(createElement(Harness, {
      ...acceptedProps(onAcceptSend),
      draftKey: "channel/c-reconcile",
      onDraftChange,
      onDirty,
    }))
    await act(async () => { editorOptions.onCreate?.({ editor: mockEditor }) })
    expect(controllerView.sendDisabled).toBe(true)

    // 1. Composition update while view.composing is true immediately enables Send & marks dirty.
    await act(async () => {
      editorOptions.editorProps.handleDOMEvents.compositionstart()
      mockEditor.view.composing = true
      docEmpty = false
      editorOptions.onUpdate({ editor: mockEditor })
    })
    expect(controllerView.sendDisabled).toBe(false)
    expect(onDirty).toHaveBeenCalledWith(true)
    expect(mocks.writeDraft).not.toHaveBeenCalled()

    // 2. Composing InputEvent does not clear composing state; non-composing input clears & flushes draft.
    const composingInput = new InputEvent("input", { isComposing: true })
    await act(async () => {
      editorOptions.editorProps.handleDOMEvents.input?.(mockEditor.view, composingInput)
    })
    expect(mocks.writeDraft).not.toHaveBeenCalled()

    mockEditor.view.composing = false
    const nonComposingInput = new InputEvent("input", { isComposing: false })
    await act(async () => {
      editorOptions.editorProps.handleDOMEvents.input?.(mockEditor.view, nonComposingInput)
    })
    expect(mocks.writeDraft).toHaveBeenCalledTimes(1)

    // 3. Non-composing beforeinput (and plain Event) & non-composing keydown also unstick isComposingRef.
    mocks.writeDraft.mockClear()
    await act(async () => {
      editorOptions.editorProps.handleDOMEvents.compositionstart()
      mockEditor.view.composing = true
      editorOptions.onUpdate({ editor: mockEditor })
      mockEditor.view.composing = false
      editorOptions.editorProps.handleDOMEvents.beforeinput?.(
        mockEditor.view,
        new InputEvent("beforeinput", { isComposing: false }),
      )
    })
    expect(mocks.writeDraft).toHaveBeenCalledTimes(1)

    mocks.writeDraft.mockClear()
    await act(async () => {
      editorOptions.editorProps.handleDOMEvents.compositionstart()
      mockEditor.view.composing = true
      editorOptions.onUpdate({ editor: mockEditor })
      mockEditor.view.composing = false
      editorOptions.editorProps.handleDOMEvents.keydown?.(mockEditor.view, {
        key: "a",
        isComposing: false,
        keyCode: 65,
        preventDefault: vi.fn(),
      } as unknown as KeyboardEvent)
    })
    expect(mocks.writeDraft).toHaveBeenCalledTimes(1)

    // 4. compositioncancel clears composing state and restores placeholder when doc is empty.
    docEmpty = true
    await act(async () => {
      editorOptions.onUpdate({ editor: mockEditor })
      editorOptions.editorProps.handleDOMEvents.compositionstart()
      expect(controllerView.showPlaceholder).toBe(false)
      editorOptions.editorProps.handleDOMEvents.compositioncancel?.()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(controllerView.showPlaceholder).toBe(true)

    // 5. send() calls domObserver.forceFlush(true) before reading doc, and supports flush() fallback.
    docEmpty = true
    await act(async () => {
      controllerView.onSend()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(forceFlush).toHaveBeenCalledWith(true)
    expect(onAcceptSend).toHaveBeenCalledExactlyOnceWith("dictated text", undefined, "everyone")

    onAcceptSend.mockClear()
    docEmpty = true
    ;(mockEditor.view as unknown as { domObserver: { flush: typeof fallbackFlush } }).domObserver = {
      flush: fallbackFlush,
    }
    await act(async () => {
      controllerView.onSend()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(fallbackFlush).toHaveBeenCalledOnce()
    expect(onAcceptSend).toHaveBeenCalledExactlyOnceWith("dictated text", undefined, "everyone")

    // 6. send() clears stuck isComposingRef when view.composing is already false (even if send is empty/aborted).
    docEmpty = true
    mockEditor.view.composing = false
    ;(mockEditor.view as unknown as { domObserver?: unknown }).domObserver = undefined
    await act(async () => {
      editorOptions.editorProps.handleDOMEvents.compositionstart()
    })
    expect(controllerView.showPlaceholder).toBe(false)
    await act(async () => {
      controllerView.onSend()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(controllerView.showPlaceholder).toBe(true)
    view.unmount()
  })

  it("defers autoFocus to rAF + schedulePostFrame, cancels on unmount/channel switch, and skips when guards trip post-paint", async () => {
    editor.isFocused = false
    const rafQueue = new Map<number, FrameRequestCallback>()
    let nextRafId = 1
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    })
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafQueue.delete(id)
    })
    const flushNextRaf = () => {
      const entries = Array.from(rafQueue.entries())
      rafQueue.clear()
      for (const [, cb] of entries) cb(16)
    }
    const flushPostFrameTick = () => new Promise<void>((resolve) => {
      schedulePostFrame(resolve)
    })

    try {
      // 1. Does not focus synchronously on mount or immediately inside rAF; runs after schedulePostFrame.
      let renderer!: ReturnType<typeof render>
      await act(async () => {
        renderer = render(createElement(Harness, {
          ...acceptedProps(vi.fn(() => true)),
          autoFocus: true,
        }))
      })
      expect(viewFocus).not.toHaveBeenCalled()
      act(() => { flushNextRaf() })
      expect(viewFocus).not.toHaveBeenCalled()
      await act(async () => { await flushPostFrameTick() })
      expect(viewFocus).toHaveBeenCalledTimes(1)
      expect(dispatch).toHaveBeenCalledWith({ selection: { from: 10, to: 10 } })
      expect(focus).not.toHaveBeenCalled()
      viewFocus.mockClear()
      dispatch.mockClear()

      // 2. Cancels pending rAF on channel switch so only the latest channel focuses once.
      await act(async () => {
        renderer.rerender(createElement(Harness, {
          ...acceptedProps(vi.fn(() => true)),
          channel: "beta",
          draftKey: "server/beta",
          autoFocus: true,
        }))
      })
      expect(rafQueue.size).toBe(1)
      await act(async () => {
        renderer.rerender(createElement(Harness, {
          ...acceptedProps(vi.fn(() => true)),
          channel: "gamma",
          draftKey: "server/gamma",
          autoFocus: true,
        }))
      })
      expect(cancelRafSpy).toHaveBeenCalled()
      expect(rafQueue.size).toBe(1)
      act(() => { flushNextRaf() })
      await act(async () => { await flushPostFrameTick() })
      expect(viewFocus).toHaveBeenCalledTimes(1)
      expect(focus).not.toHaveBeenCalled()
      viewFocus.mockClear()

      // 3. Cancels pending post-frame callback on unmount before flushPostFrameQueue runs.
      await act(async () => {
        renderer.rerender(createElement(Harness, {
          ...acceptedProps(vi.fn(() => true)),
          channel: "delta",
          draftKey: "server/delta",
          autoFocus: true,
        }))
      })
      act(() => { flushNextRaf() })
      renderer.unmount()
      await act(async () => { await flushPostFrameTick() })
      expect(viewFocus).not.toHaveBeenCalled()

      // 4. Same-tick sibling schedulePostFrame unmount trips cancelled guard cleanly.
      await act(async () => {
        renderer = render(createElement(Harness, {
          ...acceptedProps(vi.fn(() => true)),
          channel: "same-tick",
          autoFocus: true,
        }))
      })
      schedulePostFrame(() => { renderer.unmount() })
      act(() => { flushNextRaf() })
      await act(async () => { await flushPostFrameTick() })
      expect(viewFocus).not.toHaveBeenCalled()

      // 5. Skips focus when rail item, blocking dialog, menu, shouldAutoFocus=false, isDestroyed, isFocused, or inactive trips before post-paint callback.
      const rail = document.createElement("div")
      rail.setAttribute("data-testid", "community-server-rail-scroll")
      const railButton = document.createElement("button")
      rail.appendChild(railButton)
      document.body.appendChild(rail)
      try {
        await act(async () => {
          renderer = render(createElement(Harness, {
            ...acceptedProps(vi.fn(() => true)),
            channel: "rail-guard",
            autoFocus: true,
          }))
        })
        railButton.focus()
        act(() => { flushNextRaf() })
        await act(async () => { await flushPostFrameTick() })
        expect(viewFocus).not.toHaveBeenCalled()
        railButton.blur()
        renderer.unmount()
      } finally {
        rail.remove()
      }

      const prevDom = editor.view.dom
      const domNode = document.createElement("div")
      editor.view.dom = Object.assign(domNode, { blur: vi.fn(), focus: vi.fn() }) as unknown as typeof editor.view.dom
      const dialog = document.createElement("div")
      dialog.setAttribute("role", "dialog")
      document.body.appendChild(dialog)
      try {
        await act(async () => {
          renderer = render(createElement(Harness, {
            ...acceptedProps(vi.fn(() => true)),
            channel: "dialog-guard",
            autoFocus: true,
          }))
        })
        act(() => { flushNextRaf() })
        await act(async () => { await flushPostFrameTick() })
        expect(viewFocus).not.toHaveBeenCalled()
        renderer.unmount()
      } finally {
        dialog.remove()
      }

      const menu = document.createElement("div")
      menu.setAttribute("role", "menu")
      const menuItem = document.createElement("button")
      menu.appendChild(menuItem)
      document.body.appendChild(menu)
      try {
        await act(async () => {
          renderer = render(createElement(Harness, {
            ...acceptedProps(vi.fn(() => true)),
            channel: "menu-guard",
            autoFocus: true,
          }))
        })
        menuItem.focus()
        act(() => { flushNextRaf() })
        await act(async () => { await flushPostFrameTick() })
        expect(viewFocus).not.toHaveBeenCalled()
        menuItem.blur()
        renderer.unmount()
      } finally {
        menu.remove()
        editor.view.dom = prevDom
      }

      let allowFocus = true
      await act(async () => {
        renderer = render(createElement(Harness, {
          ...acceptedProps(vi.fn(() => true)),
          channel: "predicate-guard",
          autoFocus: true,
          shouldAutoFocus: () => allowFocus,
        }))
      })
      allowFocus = false
      act(() => { flushNextRaf() })
      await act(async () => { await flushPostFrameTick() })
      expect(viewFocus).not.toHaveBeenCalled()
      renderer.unmount()

      await act(async () => {
        renderer = render(createElement(Harness, {
          ...acceptedProps(vi.fn(() => true)),
          channel: "destroyed-guard",
          autoFocus: true,
        }))
      })
      editor.isDestroyed = true
      act(() => { flushNextRaf() })
      await act(async () => { await flushPostFrameTick() })
      expect(viewFocus).not.toHaveBeenCalled()
      editor.isDestroyed = false
      renderer.unmount()

      await act(async () => {
        renderer = render(createElement(Harness, {
          ...acceptedProps(vi.fn(() => true)),
          channel: "already-focused-guard",
          autoFocus: true,
        }))
      })
      editor.isFocused = true
      act(() => { flushNextRaf() })
      await act(async () => { await flushPostFrameTick() })
      expect(viewFocus).not.toHaveBeenCalled()
      editor.isFocused = false
      renderer.unmount()

      await act(async () => {
        renderer = render(createElement(Harness, {
          ...acceptedProps(vi.fn(() => true)),
          channel: "inactive-protocol-guard",
          autoFocus: true,
        }))
      })
      editor.on.mock.calls.filter(([event]) => event === "destroy").at(-1)?.[1]?.()
      act(() => { flushNextRaf() })
      await act(async () => { await flushPostFrameTick() })
      expect(viewFocus).not.toHaveBeenCalled()
      renderer.unmount()
    } finally {
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  })
})
