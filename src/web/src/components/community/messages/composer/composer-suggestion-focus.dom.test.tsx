import { createRef, useLayoutEffect, type ComponentProps, type ReactNode } from "react"
import { EditorContent, type Editor } from "@tiptap/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { USE_SERVER_DEFAULT } from "@alook/shared"
import { act, fireEvent, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { conversationEntryFixture, seedConversationEntry } from "@/test/conversation-entry-fixtures"
import { readComposerDraft, writeComposerDraft } from "@/lib/community/messages/composer-draft"
import { ConversationActivityContext } from "@/contexts/view-activity"
import type { Member } from "@/lib/community/models/people"
import { CommunityMentionList, ChannelRefList } from "./composer-suggestion-popups"
import { ComposerView } from "./composer-view"
import type { ComposerHandle, ComposerProps } from "./composer-types"
import { useComposerController } from "./use-composer-controller"
import { tid } from "@/lib/community/testids"
import { TextChannelSurface } from "../../channels/text-channel-surface"
import { ThreadChannelSurface } from "../../channels/thread-channel-surface"
import { NATIVE_MOBILE_BACK_EVENT, useNativeMobileBack } from "@/hooks/community/use-native-mobile-back"
import type { MessageChannelControllerValue } from "../list/message-channel-controller"
import { COMPOSER_PICKER_RETURN_EVENT } from "./composer-file-picker-keyboard"

const files = vi.hoisted(() => ({
  pendingFiles: [], readPendingFiles: () => [], clearPendingFiles: vi.fn(),
  transferPendingFiles: vi.fn(), awaitPendingFiles: async () => [], addPendingFiles: vi.fn(),
  fileInputRef: { current: null as HTMLInputElement | null }, handleFileSelect: vi.fn(), removePendingFile: vi.fn(),
  dragging: false, handleDragEnter: vi.fn(), handleDragLeave: vi.fn(),
  handleDragOver: vi.fn(), handleDrop: vi.fn(),
}))
vi.mock("@/hooks/use-file-attachments", () => ({ useFileAttachments: () => files }))
vi.mock("@/hooks/use-hover-capable", () => ({ useHoverCapable: () => true }))

const surfaces = vi.hoisted(() => ({
  breakpoint: "desktop" as "unknown" | "mobile" | "desktop",
  navigationBlocked: false,
  probes: new Map<string, { current: ReturnType<typeof useComposerController> | null }>(),
}))
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => surfaces.breakpoint }))
vi.mock("@/hooks/community/use-channel-message-feed", () => ({
  useChannelMessageFeed: () => ({ messages: [], isLoading: false, readSnapshotFetching: false, anchorInCache: true, navigationBlocked: surfaces.navigationBlocked }),
}))
vi.mock("@/components/community/channels/channel-header", () => ({ ChannelHeader: () => null }))
vi.mock("@/components/community/shell/community-panel", () => ({ CommunityPanel: () => null }))
vi.mock("@/components/community/messages/list/message-list", () => ({ MessageList: () => null }))
vi.mock("@/components/community/messages/message-context-sheet", () => ({ MessageContextSheet: () => null }))
vi.mock("@/hooks/community/thread-opener-read-handoff", () => ({ useClaimThreadOpenerReadHandoff: () => {} }))
vi.mock("@/components/community/messages/thread-opener", () => ({ ThreadOpener: () => null }))
vi.mock("@/contexts/community/module-route", () => ({ useCommunityRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }))
vi.mock("@/hooks/community/mutations", () => ({
  useDeleteChannel: () => ({ mutateAsync: vi.fn(async () => {}) }),
  useRenameChannel: () => ({ mutateAsync: vi.fn(async () => {}) }),
  useToggleReactionApi: () => vi.fn(),
}))
vi.mock("@/components/community/messages/composer/composer", async () => {
  const { forwardRef } = await import("react")
  return {
    Composer: forwardRef<ComposerHandle, ComposerProps>((options, handle) => {
      const key = options.draftKey!
      if (!surfaces.probes.has(key)) surfaces.probes.set(key, { current: null })
      return <Harness {...options} handle={handle} probeRef={surfaces.probes.get(key)!} />
    }),
  }
})
vi.mock("@/components/community/messages/list/message-channel-controller", () => ({
  MessageChannelController: ({ children, feed }: { children: (value: MessageChannelControllerValue) => ReactNode; feed: MessageChannelControllerValue["feed"] }) => children({
    feed,
    pinnedIds: new Set(), replyTo: null, setReplyTo: vi.fn(),
    scrollTargetId: null, setScrollTargetId: vi.fn(), consumeScrollTarget: vi.fn(),
    contextTarget: null, setContextTarget: vi.fn(), openContextSeq: vi.fn(), openContextId: vi.fn(),
    onSheetReply: vi.fn(), jumpToSeq: vi.fn(), jumpToQuote: vi.fn(),
    messageActions: {} as MessageChannelControllerValue["messageActions"],
    threadActions: {} as MessageChannelControllerValue["threadActions"],
    localSubmitVersion: 0,
    acceptMessage: vi.fn(() => true), sendDecisionReply: vi.fn(async () => ({ replyToId: null })), handleTyping: vi.fn(), typingScope: "ch:test",
  }),
}))

type View = ReturnType<typeof useComposerController>
type Probe = { current: View | null }
const ada: Member = { id: "member-ada", userId: "user-ada", name: "Ada", discriminator: "0001", avatar: "A", avatarVersion: 0, status: "online", sub: "", role: "member" }
const general = { id: "channel-general", name: "general", serverId: "server-one", serverName: "One", serverDiscriminator: "0001" }
const props: ComposerProps = {
  channel: "general", context: "channel", members: [ada], channelRefCandidates: [general],
  sendContract: "accepted", onAcceptSend: () => true, hideAttach: true,
}
const textSurfaceProps: ComponentProps<typeof TextChannelSurface> = {
  channelId: "parent", serverId: "server-one", serverParam: "server-one", channelName: "parent",
  viewer: { id: "viewer", name: "Viewer", avatar: "V" }, canManagePins: false, anchorMessageId: null,
  notificationLevel: USE_SERVER_DEFAULT, onSetNotificationLevel: vi.fn(),
  composerMembers: [ada], composerMentionCandidates: undefined, channelRefCandidates: [general],
  memberPanelProps: { members: [], membersLoading: false, membersLoadingMore: false, membersHasMore: false },
  manageMembersDialog: null, uiHandlers: {}, onOpenThread: vi.fn(), onOpenProfile: vi.fn(), resolveUserName: (id) => id,
}

function Harness({ probeRef, handle, ...options }: ComposerProps & { probeRef: Probe; handle?: React.Ref<ComposerHandle> }) {
  const view = useComposerController(options, handle ?? null)
  useLayoutEffect(() => { probeRef.current = view }, [probeRef, view])
  return <>
    <EditorContent editor={view.editor} />
    <CommunityMentionList state={view.mentionPopup} presentation={view.mentionPresentation} />
    <ChannelRefList state={view.channelRefPopup} presentation={view.channelRefPresentation} />
  </>
}

async function editorOf(probeRef: Probe): Promise<Editor> {
  await waitFor(() => expect(probeRef.current?.editor).toBeTruthy())
  return probeRef.current!.editor!
}

async function type(editor: Editor, value: string) {
  await act(async () => {
    editor.view.dom.focus()
    editor.commands.insertContent(value)
  })
}

function dispatchDeletion(editor: Editor, key: "Delete" | "Backspace", options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", {
    key, code: key,
    bubbles: true, cancelable: true, ...options,
  })
  Object.defineProperty(event, "keyCode", { value: key === "Delete" ? 46 : 8 })
  editor.view.dom.dispatchEvent(event)
  return event
}

function BackListener({ replacePath }: { replacePath: (path: string) => void }) {
  useNativeMobileBack({ dismissShellOverlay: () => false, parentPath: "/c/me", replacePath })
  return null
}

describe("composer suggestion focus with installed TipTap", () => {
  it.each(["same editor", "activity", "scope", "Send", "unmount", "imperative original path"])("qualifies an actual controller picker lease on %s", async (takeover) => {
    const originalNative = Object.getOwnPropertyDescriptor(window, "webkit")
    const originalTauri = Object.getOwnPropertyDescriptor(window, "__TAURI__")
    const post = vi.fn(async (command: { command: string; token: string } | string) =>
      typeof command === "string" ? { resizesViewport: true } : { captured: true, restoring: true })
    Object.defineProperty(window, "__TAURI__", { configurable: true, value: {} })
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { alookKeyboard: { postMessage: post } } } })
    const input = document.createElement("input")
    input.type = "file"
    document.body.appendChild(input)
    files.fileInputRef.current = input
    const click = vi.spyOn(input, "click").mockImplementation(() => {})
    const probeRef: Probe = { current: null }, handle = createRef<ComposerHandle>()
    const node = (active = true, channel = "general") => <ConversationActivityContext value={active}>
      <Harness {...props} probeRef={probeRef} handle={handle} channel={channel} />
    </ConversationActivityContext>
    const view = render(node())
    try {
      const editor = await editorOf(probeRef)
      await type(editor, "alpha beta gamma")
      await act(async () => { editor.commands.setTextSelection({ from: 6, to: 10 }) })
      if (takeover === "imperative original path") {
        await act(async () => { handle.current!.openFilePicker(); input.dispatchEvent(new Event("cancel")) })
        expect(click).toHaveBeenCalledOnce()
        expect(post.mock.calls.filter(([command]) => typeof command !== "string" && command.command === "capturePicker")).toHaveLength(1)
        view.rerender(node(false))
        await act(async () => { handle.current!.openFilePicker(); probeRef.current!.onUploadFile() })
        expect(click).toHaveBeenCalledOnce()
        return
      }
      await act(async () => { probeRef.current!.onUploadFile() })
      expect(click).toHaveBeenCalledOnce()
      const capture = post.mock.calls.find(([command]) => typeof command !== "string" && command.command === "capturePicker")?.[0]
      if (!capture || typeof capture === "string") throw new Error("Expected native picker capture")
      await act(async () => { input.dispatchEvent(new Event("cancel")) })
      const token = capture.token
      expect(post).toHaveBeenCalledWith({ command: "restorePicker", token })
      const focus = vi.spyOn(editor.view, "focus")
      const doc = editor.getJSON(), selection = editor.state.selection.toJSON()
      if (takeover === "activity") view.rerender(node(false))
      if (takeover === "scope") view.rerender(node(true, "other-channel"))
      if (takeover === "Send") await act(async () => { handle.current!.submitNow() })
      if (takeover === "unmount") view.unmount()
      const before = focus.mock.calls.length
      await act(async () => { window.dispatchEvent(new CustomEvent(COMPOSER_PICKER_RETURN_EVENT, { detail: token })) })
      expect(focus.mock.calls.length).toBe(before + (takeover === "same editor" ? 1 : 0))
      if (takeover === "same editor") {
        expect(editor.getJSON()).toEqual(doc)
        expect(editor.state.selection.toJSON()).toEqual(selection)
        expect(editor.view.hasFocus()).toBe(true)
        expect(post).not.toHaveBeenCalledWith({ command: "cancelPicker", token })
      } else {
        expect(post).toHaveBeenCalledWith({ command: "cancelPicker", token })
      }
    } finally {
      view.unmount()
      files.fileInputRef.current = null
      input.remove()
      if (originalNative) Object.defineProperty(window, "webkit", originalNative)
      else Reflect.deleteProperty(window, "webkit")
      if (originalTauri) Object.defineProperty(window, "__TAURI__", originalTauri)
      else Reflect.deleteProperty(window, "__TAURI__")
    }
  })

  it.each([
    ["text", false], ["text", true], ["thread", false], ["thread", true],
  ] as const)("keeps a %s editor and draft through window qualification with embedded=%s", async (kind, embedded) => {
    const channelId = kind === "text" ? "parent" : "child"
    const key = `server-one/${channelId}`
    const draft = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Keep this draft" }] }] }
    writeComposerDraft(`viewer:${key}`, draft)
    const node = (routeActive = true) => <ConversationActivityContext value={routeActive}>
      {kind === "text" ? <TextChannelSurface {...textSurfaceProps} embedded={embedded} /> : <ThreadChannelSurface
        {...textSurfaceProps} channelId="child" channelName="child" parentChannelId="parent" parentMessageId="opener"
        parentIsForum={false} canRenameThread={false} onNavigateParent={vi.fn()} onOpenChild={vi.fn()} embedded={embedded}
      />}
    </ConversationActivityContext>
    surfaces.navigationBlocked = true
    const view = render(node())
    const probe = surfaces.probes.get(key)!
    const editor = await editorOf(probe)
    const input = editor.view.dom
    const footer = screen.getByTestId("community-composer-shell")
    await waitFor(() => expect(editor.getJSON()).toEqual(draft))
    expect(input.getAttribute("contenteditable")).toBe("false")
    expect(footer).toBeVisible()
    expect(footer.hasAttribute("inert")).toBe(true)
    expect(document.activeElement).not.toBe(input)
    expect(view.container.querySelectorAll('[contenteditable="true"]')).toHaveLength(0)

    surfaces.navigationBlocked = false
    view.rerender(node())
    expect(editor.isEditable).toBe(true)
    expect(footer.hasAttribute("inert")).toBe(false)
    await type(editor, " + edit")
    const edited = editor.getJSON()
    const retainedMeme = probe.current!.onSelectMeme
    for (const [routeActive, blocked] of [[true, true], [false, false], [true, true], [true, false]] as const) {
      surfaces.navigationBlocked = blocked
      view.rerender(node(routeActive))
      const active = routeActive && !blocked
      expect(probe.current!.editor).toBe(editor)
      expect(editor.view.dom).toBe(input)
      expect(screen.getByTestId("community-composer-shell")).toBe(footer)
      expect(footer).toBeVisible()
      expect(editor.isEditable).toBe(active)
      expect(input.getAttribute("contenteditable")).toBe(String(active))
      expect(footer.hasAttribute("inert")).toBe(!active)
      if (!active) {
        await act(async () => {
          retainedMeme?.({
            id: "m1", attachmentId: "a1", sourceHash: "h1",
            contentType: "image/webp", size: 100, width: 120, height: 120,
            url: "/api/a1", thumbnailUrl: null, displayMode: "sticker",
            lastUsedAt: null, createdAt: 1765792800000,
          })
        })
        await waitFor(() => expect(editor.isFocused).toBe(false))
        expect(view.container.querySelectorAll('[contenteditable="true"]')).toHaveLength(0)
      }
      expect(editor.getJSON()).toEqual(edited)
      expect(readComposerDraft(`viewer:${key}`)).toEqual(edited)
    }
    await type(editor, " 🙂")
    expect(editor.getText()).toContain("🙂")
  })

  it("defers a canonical reply mention until active and applies it once to the retained editor", async () => {
    const owner = await createCommunityQueryOwner()
    await seedConversationEntry(owner.client, conversationEntryFixture())
    const probeRef: Probe = { current: null }
    const reply = { id: "m1", authorId: "peer", authorName: "Peer", text: "Body" }
    const node = (active: boolean) => <CommunityTestProvider client={owner.client} registry={owner.registry}>
      <ConversationActivityContext value={active}>
        <Harness {...props} probeRef={probeRef} draftKey="deferred-reply" replyingTo={reply} />
      </ConversationActivityContext>
    </CommunityTestProvider>
    const view = render(node(false))
    const editor = await editorOf(probeRef)
    const original = editor.getJSON()
    const mentions = () => {
      const ids: string[] = []
      editor.state.doc.descendants((node) => { if (node.type.name === "mention") ids.push(node.attrs.id) })
      return ids
    }
    expect(mentions()).toEqual([])
    expect(editor.isFocused).toBe(false)
    view.rerender(node(false))
    expect(editor.getJSON()).toEqual(original)
    view.rerender(node(true))
    await waitFor(() => expect(mentions()).toEqual(["peer"]))
    await waitFor(() => expect(editor.isFocused).toBe(true))
    const replied = editor.getJSON()
    for (const active of [true, false, true]) {
      view.rerender(node(active))
      expect(probeRef.current!.editor).toBe(editor)
      expect(mentions()).toEqual(["peer"])
      expect(editor.getJSON()).toEqual(replied)
    }
  })

  it("retains the editor and draft while background focus and submission are disabled", async () => {
    const probeRef: Probe = { current: null }, handle = createRef<ComposerHandle>()
    const accept = vi.fn(() => true)
    const node = (active: boolean) => <ConversationActivityContext value={active}>
      <Harness {...props} probeRef={probeRef} handle={handle} draftKey="background" onAcceptSend={accept} autoFocus />
    </ConversationActivityContext>
    const view = render(node(true))
    const editor = await editorOf(probeRef)
    await type(editor, "Keep parent draft")
    const document = editor.getJSON()
    view.rerender(node(false))
    expect(probeRef.current!.editor).toBe(editor)
    expect(editor.isEditable).toBe(false)
    await act(async () => { handle.current!.focusEditor(); handle.current!.submitNow() })
    await waitFor(() => expect(editor.isFocused).toBe(false))
    expect(accept).not.toHaveBeenCalled()
    expect(editor.getJSON()).toEqual(document)
    view.rerender(node(true))
    expect(probeRef.current!.editor).toBe(editor)
    expect(editor.isEditable).toBe(true)
    expect(editor.getJSON()).toEqual(document)
    await act(async () => { handle.current!.submitNow() })
    await waitFor(() => expect(accept).toHaveBeenCalledOnce())
  })

  beforeEach(() => {
    localStorage.clear()
    surfaces.breakpoint = "desktop"
    surfaces.navigationBlocked = false
    surfaces.probes.clear()
    const rect = new DOMRect(10, 20, 1, 18)
    Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => rect })
    Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [rect] })
  })
  afterEach(() => {
    delete (Range.prototype as Partial<Range>).getBoundingClientRect
    delete (Range.prototype as Partial<Range>).getClientRects
    delete (document as Partial<Document>).elementFromPoint
    vi.restoreAllMocks()
  })

  it.each(["@", "/"])("native Back closes the active %s suggestion without leaving the draft", async (trigger) => {
    const probeRef: Probe = { current: null }
    const replacePath = vi.fn()
    render(<><BackListener replacePath={replacePath} /><Harness {...props} probeRef={probeRef} draftKey="native-back" /></>)
    const editor = await editorOf(probeRef)
    await type(editor, trigger)
    await screen.findByTestId(trigger === "@" ? "community-mention-popup" : "community-channel-ref-popup")
    const draft = editor.getJSON()
    const event = new Event(NATIVE_MOBILE_BACK_EVENT, { cancelable: true })
    act(() => { window.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)
    expect(probeRef.current!.mentionPopup.command).toBeNull()
    expect(probeRef.current!.channelRefPopup.command).toBeNull()
    expect(editor.getJSON()).toEqual(draft)
    expect(readComposerDraft("viewer:native-back")).toEqual(draft)
    expect(replacePath).not.toHaveBeenCalled()
  })

  it("replays a replaced mention source and lets native Back retire its aborted search", async () => {
    const probeRef: Probe = { current: null }
    const replacePath = vi.fn(), oldSearch = vi.fn()
    const nextSearch = vi.fn((query: string) => {
      if (!query) throw new DOMException("Retired source", "AbortError")
    })
    const listener = <BackListener replacePath={replacePath} />
    const renderer = render(<>{listener}<Harness {...props} probeRef={probeRef} draftKey="replaced-source" mentionCandidates={{ loading: false, failed: false, search: oldSearch, searchQuery: "ada", searchStatus: "ready" }} /></>)
    const editor = await editorOf(probeRef)
    await type(editor, "@ada")
    await screen.findByTestId("community-mention-popup")
    const draft = editor.getJSON()
    await act(async () => {
      renderer.rerender(<>{listener}<Harness {...props} probeRef={probeRef} draftKey="replaced-source" mentionCandidates={{ loading: false, failed: false, search: nextSearch, searchQuery: "", searchStatus: "idle" }} /></>)
    })
    await waitFor(() => expect(nextSearch).toHaveBeenCalledWith("ada"))
    expect(probeRef.current!.mentionPopup.command).toBeTypeOf("function")
    const back = new Event(NATIVE_MOBILE_BACK_EVENT, { cancelable: true })
    act(() => { window.dispatchEvent(back) })
    expect(back.defaultPrevented).toBe(true)
    expect(nextSearch).toHaveBeenLastCalledWith("")
    expect(probeRef.current!.mentionPopup.command).toBeNull()
    expect(editor.view.hasFocus()).toBe(true)
    expect(editor.getJSON()).toEqual(draft)
    expect(readComposerDraft("viewer:replaced-source")).toEqual(draft)
    expect(replacePath).not.toHaveBeenCalled()
    await act(async () => {
      renderer.rerender(<>{listener}<Harness {...props} probeRef={probeRef} draftKey="replaced-source" mentionCandidates={{ loading: false, failed: false, search: nextSearch, searchQuery: "ada", searchStatus: "ready" }} /></>)
      editor.view.dispatch(editor.state.tr)
    })
    expect(probeRef.current!.mentionPopup.command).toBeNull()
    expect(editor.getJSON()).toEqual(draft)
    act(() => { window.dispatchEvent(new Event(NATIVE_MOBILE_BACK_EVENT, { cancelable: true })) })
    expect(replacePath).toHaveBeenCalledExactlyOnceWith("/c/me")
  })

  it("native Back remains with a composing editor", async () => {
    const probeRef: Probe = { current: null }
    const replacePath = vi.fn()
    render(<><BackListener replacePath={replacePath} /><Harness {...props} probeRef={probeRef} /></>)
    const editor = await editorOf(probeRef)
    await type(editor, "test")
    act(() => { fireEvent.compositionStart(editor.view.dom) })
    const draft = editor.getJSON()
    act(() => { window.dispatchEvent(new Event(NATIVE_MOBILE_BACK_EVENT, { cancelable: true })) })
    expect(editor.getJSON()).toEqual(draft)
    expect(replacePath).not.toHaveBeenCalled()
    act(() => { fireEvent.compositionEnd(editor.view.dom) })
  })

  it("retires a destroyed editor owner and gives a rebuilt editor its own Back", async () => {
    const first: Probe = { current: null }, second: Probe = { current: null }
    const replacePath = vi.fn()
    const listener = <BackListener replacePath={replacePath} />
    const view = render(<>{listener}<Harness key="first" {...props} probeRef={first} draftKey="retiring-editor" /></>)
    const oldEditor = await editorOf(first)
    await type(oldEditor, "@a")
    await screen.findByTestId("community-mention-popup")
    view.rerender(<>{listener}<Harness key="second" {...props} probeRef={second} draftKey="rebuilt-editor" /></>)
    await waitFor(() => { expect(oldEditor.isDestroyed).toBe(true) })
    const editor = await editorOf(second)
    await type(editor, "/g")
    await screen.findByTestId("community-channel-ref-popup")
    act(() => { window.dispatchEvent(new Event(NATIVE_MOBILE_BACK_EVENT, { cancelable: true })) })
    expect(second.current!.channelRefPopup.command).toBeNull()
    expect(editor.getText()).toBe("/g")
    expect(replacePath).not.toHaveBeenCalled()
    act(() => { window.dispatchEvent(new Event(NATIVE_MOBILE_BACK_EVENT, { cancelable: true })) })
    expect(replacePath).toHaveBeenCalledExactlyOnceWith("/c/me")
  })

  it("keeps the current thread edit and candidate when an embedded parent mounts late, then accepts a parent click", async () => {
    const probeRef: Probe = { current: null }
    const thread = <Harness key="thread" {...props} context="thread" draftKey="late-thread" probeRef={probeRef} autoFocus />
    const renderer = render(<>{thread}</>)
    const editor = await editorOf(probeRef)
    await waitFor(() => expect(editor.isFocused).toBe(true))
    await type(editor, "@a")
    const candidateId = "community-mention-option-member-ada"
    await screen.findByTestId(candidateId)
    const input = editor.view.dom
    const selection = editor.state.selection.toJSON()
    const draft = editor.getJSON()
    const candidateCommand = probeRef.current!.mentionPopup.command

    for (const breakpoint of ["unknown", "desktop", "mobile", "desktop"] as const) {
      surfaces.breakpoint = breakpoint
      await act(async () => {
        renderer.rerender(<><TextChannelSurface key="parent" {...textSurfaceProps} embedded />{thread}</>)
      })
      await act(async () => {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      })
      expect(editor.view.dom).toBe(input)
      expect(document.activeElement).toBe(input)
      expect(editor.isFocused).toBe(true)
      expect(editor.state.selection.toJSON()).toEqual(selection)
      expect(editor.getJSON()).toEqual(draft)
      expect(readComposerDraft("viewer:late-thread")).toEqual(draft)
      expect(probeRef.current!.mentionPopup.command).toBe(candidateCommand)
      expect(screen.getByTestId(candidateId)).toBeVisible()
    }

    const parent = await editorOf(surfaces.probes.get("server-one/parent")!)
    document.elementFromPoint = vi.fn(() => parent.view.dom)
    vi.spyOn(window, "scrollBy").mockImplementation(() => {})
    await act(async () => { await setupUser().click(parent.view.dom) })
    expect(document.activeElement).toBe(parent.view.dom)
    expect(parent.isFocused).toBe(true)
    await act(async () => { parent.commands.insertContent("parent input") })
    expect(parent.getText()).toBe("parent input")
    expect(readComposerDraft("viewer:server-one/parent")).toEqual(parent.getJSON())
    expect(editor.getJSON()).toEqual(draft)
    expect(readComposerDraft("viewer:late-thread")).toEqual(draft)
    expect(probeRef.current!.mentionPopup.command).toBeNull()
    expect(screen.queryByTestId(candidateId)).toBeNull()
  })

  it.each(["unknown", "mobile"] as const)("waits for desktop before focusing a full-page %s text conversation and accepts its input", async (breakpoint) => {
    surfaces.breakpoint = breakpoint
    const renderer = render(<TextChannelSurface {...textSurfaceProps} />)
    const editor = await editorOf(surfaces.probes.get("server-one/parent")!)
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    })
    expect(document.activeElement).not.toBe(editor.view.dom)
    expect(editor.isFocused).toBe(false)

    surfaces.breakpoint = "desktop"
    await act(async () => { renderer.rerender(<TextChannelSurface {...textSurfaceProps} />) })
    await waitFor(() => expect(document.activeElement).toBe(editor.view.dom))
    expect(surfaces.probes.get("server-one/parent")!.current!.editor).toBe(editor)
    expect(editor.isFocused).toBe(true)
    await act(async () => { editor.commands.insertContent("full-page input") })
    expect(editor.getText()).toBe("full-page input")
    expect(readComposerDraft("viewer:server-one/parent")).toEqual(editor.getJSON())
  })

  it.each(["@", "@a", "/"])("restores %s without opening; focus alone stays quiet and an edit opens", async (trigger) => {
    const probeRef: Probe = { current: null }
    const draft = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: trigger }] }] }
    writeComposerDraft("viewer:focus-draft", draft)
    render(<Harness {...props} probeRef={probeRef} draftKey="focus-draft" autoFocus />)
    const editor = await editorOf(probeRef)
    await waitFor(() => expect(editor.isFocused).toBe(true))
    expect(editor.getText()).toBe(trigger)
    expect(probeRef.current!.mentionPopup.command).toBeNull()
    expect(probeRef.current!.channelRefPopup.command).toBeNull()
    expect(screen.queryByTestId("community-mention-popup")).toBeNull()
    expect(screen.queryByTestId("community-channel-ref-popup")).toBeNull()
    expect(readComposerDraft("viewer:focus-draft")).toEqual(draft)
    const suffix = trigger.startsWith("@") ? trigger === "@" ? "a" : "d" : "g"
    await type(editor, suffix)
    await waitFor(() => expect(trigger.startsWith("@") ? probeRef.current!.mentionPopup.command : probeRef.current!.channelRefPopup.command).toBeTypeOf("function"))
    expect(editor.getText()).toBe(`${trigger}${suffix}`)
  })

  it.each(["@", "/"])("keeps the active %s candidate and caret when automatic focus turns on", async (trigger) => {
    const probeRef: Probe = { current: null }
    const options = { ...props, probeRef, draftKey: "autofocus-boundary" }
    const renderer = render(<Harness {...options} autoFocus={false} />)
    const editor = await editorOf(probeRef)
    await type(editor, trigger === "@" ? "@a" : "/g")
    const rowId = trigger === "@" ? "community-mention-option-member-ada" : "community-channel-ref-option-channel-general"
    await screen.findByTestId(rowId)
    const selection = editor.state.selection.toJSON()
    const draft = editor.getJSON()

    for (const autoFocus of [true, false, true]) {
      await act(async () => { renderer.rerender(<Harness {...options} autoFocus={autoFocus} />) })
      expect(document.activeElement).toBe(editor.view.dom)
      expect(editor.isFocused).toBe(true)
      expect(editor.state.selection.toJSON()).toEqual(selection)
      expect(editor.getJSON()).toEqual(draft)
      expect(readComposerDraft("viewer:autofocus-boundary")).toEqual(draft)
      expect(screen.getByTestId(rowId)).toBeVisible()
    }

    await act(async () => {
      const option = screen.getByTestId(rowId)
      fireEvent.mouseDown(option)
      fireEvent.click(option)
    })
    const nodeType = trigger === "@" ? "mention" : "channelRef"
    expect(editor.getJSON().content?.[0].content?.filter((node) => node.type === nodeType)).toEqual([
      expect.objectContaining({ attrs: expect.objectContaining({ id: trigger === "@" ? ada.userId : general.id }) }),
    ])
    expect(screen.queryByTestId(rowId)).toBeNull()
    expect(readComposerDraft("viewer:autofocus-boundary")).toEqual(editor.getJSON())
  })

  it.each(["@", "/"])("moves focus between composers with only one %s popup and inert old insertion", async (trigger) => {
    const parent: Probe = { current: null }, thread: Probe = { current: null }
    render(<><Harness {...props} probeRef={parent} draftKey="parent" /><Harness {...props} context="thread" channel="thread" probeRef={thread} draftKey="thread" /></>)
    const first = await editorOf(parent), second = await editorOf(thread)
    await type(first, trigger)
    await waitFor(() => expect(trigger === "@" ? parent.current!.mentionPopup.command : parent.current!.channelRefPopup.command).toBeTypeOf("function"))
    const stale = trigger === "@" ? parent.current!.mentionPopup.command! : parent.current!.channelRefPopup.command!
    await type(second, trigger)
    await waitFor(() => expect(trigger === "@" ? thread.current!.mentionPopup.command : thread.current!.channelRefPopup.command).toBeTypeOf("function"))
    expect(parent.current!.mentionPopup.command).toBeNull()
    expect(parent.current!.channelRefPopup.command).toBeNull()
    expect(screen.getAllByTestId(trigger === "@" ? "community-mention-popup" : "community-channel-ref-popup")).toHaveLength(1)
    await act(async () => { stale({ id: "stale", label: "stale", serverId: "server-one", serverName: "One", serverDiscriminator: "0001" }) })
    expect(first.getText()).toBe(trigger)
    expect(second.getText()).toBe(trigger)
    expect(readComposerDraft("viewer:parent")).toEqual(first.getJSON())
  })

  it("preserves focus on candidate mousedown and inserts one canonical mention", async () => {
    const probeRef: Probe = { current: null }
    render(<Harness {...props} probeRef={probeRef} draftKey="clicked" />)
    const editor = await editorOf(probeRef)
    await type(editor, "@a")
    const row = await screen.findByTestId("community-mention-option-member-ada")
    await act(async () => {
      const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true })
      row.dispatchEvent(down)
      expect(down.defaultPrevented).toBe(true)
      expect(probeRef.current!.mentionPopup.command).toBeTypeOf("function")
      fireEvent.click(row)
    })
    expect(editor.isFocused).toBe(true)
    expect(editor.getJSON().content?.[0].content?.filter((node) => node.type === "mention")).toEqual([
      expect.objectContaining({ attrs: expect.objectContaining({ id: ada.userId, label: "Ada#0001" }) }),
    ])
    expect(probeRef.current!.mentionPopup.command).toBeNull()
    expect(readComposerDraft("viewer:clicked")).toEqual(editor.getJSON())
  })

  it.each(["Enter", "Tab"])("keeps IME confirmation inert, then %s inserts once", async (key) => {
    const probeRef: Probe = { current: null }
    render(<Harness {...props} probeRef={probeRef} />)
    const editor = await editorOf(probeRef)
    await type(editor, "@a")
    await screen.findByTestId("community-mention-option-member-ada")
    await act(async () => {
      fireEvent.compositionStart(editor.view.dom)
      fireEvent.keyDown(editor.view.dom, { key, isComposing: true })
    })
    expect(editor.getText()).toBe("@a")
    expect(probeRef.current!.mentionPopup.command).toBeTypeOf("function")
    await act(async () => { fireEvent.compositionEnd(editor.view.dom) })
    await waitFor(() => expect(editor.view.composing).toBe(false))
    expect(probeRef.current!.mentionPopup.items.map((item) => item.id)).toEqual([ada.id])
    await act(async () => { fireEvent.keyDown(editor.view.dom, { key }) })
    expect(editor.getText()).toBe("@a")
    expect(probeRef.current!.mentionPopup.command).toBeTypeOf("function")
    await act(async () => { fireEvent.keyDown(editor.view.dom, { key }) })
    expect(editor.getJSON().content?.[0].content?.filter((node) => node.type === "mention")).toHaveLength(1)
    expect(probeRef.current!.mentionPopup.command).toBeNull()
  })

  it.each(["@", "/"])("Escape closes empty/loading %s and canonical data cannot reopen it", async (trigger) => {
    const probeRef: Probe = { current: null }
    const search = vi.fn(), intent = vi.fn()
    const loading = { loading: true, failed: false }
    const renderer = render(<Harness {...props} probeRef={probeRef} members={[]} channelRefCandidates={[]} mentionCandidates={{ ...loading, search, searchQuery: "missing", searchStatus: "loading" }} channelRefCandidateSource={loading} onChannelRefIntent={intent} />)
    const editor = await editorOf(probeRef)
    await type(editor, `${trigger}missing`)
    await waitFor(() => expect(trigger === "@" ? probeRef.current!.mentionPopup.command : probeRef.current!.channelRefPopup.command).toBeTypeOf("function"))
    await act(async () => { fireEvent.keyDown(editor.view.dom, { key: "Escape" }) })
    expect(probeRef.current!.mentionPopup.command).toBeNull()
    expect(probeRef.current!.channelRefPopup.command).toBeNull()
    await act(async () => { renderer.rerender(<Harness {...props} probeRef={probeRef} members={[{ ...ada, name: "missing" }]} channelRefCandidates={[{ ...general, name: "missing" }]} mentionCandidates={{ loading: false, failed: false, search, searchQuery: "missing", searchStatus: "ready" }} channelRefCandidateSource={{ loading: false, failed: false }} onChannelRefIntent={intent} />) })
    await act(async () => { editor.view.dispatch(editor.state.tr) })
    expect(probeRef.current!.mentionPopup.command).toBeNull()
    expect(probeRef.current!.channelRefPopup.command).toBeNull()
    expect(editor.getText()).toBe(`${trigger}missing`)
  })

  it.each([
    ["@", "loading", "`@Ada#0001 @everyone`"],
    ["@", "empty", "`@Ada#0001 @everyone`"],
    ["/", "loading", "/missing"],
    ["/", "empty", "/missing"],
  ] as const)("Enter dismisses %s popup and sends literal text when items are empty (%s)", async (trigger, phase, literal) => {
    const probeRef: Probe = { current: null }
    const onAcceptSend = vi.fn(() => true)
    const search = vi.fn()
    const isLoading = phase === "loading"
    render(
      <Harness
        {...props}
        probeRef={probeRef}
        members={[]}
        channelRefCandidates={[]}
        onAcceptSend={onAcceptSend}
        mentionCandidates={{
          loading: isLoading,
          failed: false,
          search,
          searchQuery: isLoading ? "" : "everyone`",
          searchStatus: isLoading ? "loading" : "empty",
        }}
        channelRefCandidateSource={{ loading: isLoading, failed: false }}
      />,
    )
    const editor = await editorOf(probeRef)
    await type(editor, literal)
    await waitFor(() => {
      const popup = trigger === "@" ? probeRef.current!.mentionPopup : probeRef.current!.channelRefPopup
      expect(popup.command).toBeTypeOf("function")
      expect(popup.items).toEqual([])
    })
    if (trigger === "@") {
      expect(probeRef.current!.mentionPresentation.status).toBe(phase)
    } else {
      expect(probeRef.current!.channelRefPresentation?.status).toBe(phase)
    }
    await act(async () => { fireEvent.keyDown(editor.view.dom, { key: "Enter" }) })
    expect(onAcceptSend).toHaveBeenCalledExactlyOnceWith(literal, undefined, undefined)
    expect(probeRef.current!.mentionPopup.command).toBeNull()
    expect(probeRef.current!.channelRefPopup.command).toBeNull()
  })

  it("ends old scope before rebinding search, preserves draft and allows a new DM slash", async () => {
    const probeRef: Probe = { current: null }
    const oldSearch = vi.fn(), nextSearch = vi.fn()
    const renderer = render(<Harness {...props} probeRef={probeRef} draftKey="channel" mentionCandidates={{ loading: false, failed: false, search: oldSearch }} />)
    const editor = await editorOf(probeRef)
    await type(editor, "@")
    await waitFor(() => expect(probeRef.current!.mentionPopup.command).toBeTypeOf("function"))
    const stale = probeRef.current!.mentionPopup.command!
    oldSearch.mockClear()
    await act(async () => { renderer.rerender(<Harness {...props} probeRef={probeRef} context="dm" channel="Ada" draftKey="dm" mentionCandidates={{ loading: false, failed: false, search: nextSearch }} />) })
    expect(oldSearch).toHaveBeenCalledExactlyOnceWith("")
    expect(nextSearch).not.toHaveBeenCalled()
    await act(async () => { stale({ id: ada.id, label: "Ada#0001" }); editor.commands.clearContent(); editor.commands.insertContent("/") })
    await waitFor(() => expect(probeRef.current!.channelRefPopup.command).toBeTypeOf("function"))
    expect(probeRef.current!.mentionPopup.command).toBeNull()
    expect(editor.getText()).toBe("/")
  })

  it.each(["@", "/"])("a new scope restores %s quietly, then accepts its current edit", async (trigger) => {
    const probeRef: Probe = { current: null }
    writeComposerDraft("viewer:next", { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: trigger }] }] })
    const renderer = render(<Harness {...props} probeRef={probeRef} draftKey="previous" />)
    const editor = await editorOf(probeRef)
    await type(editor, trigger)
    await waitFor(() => expect(trigger === "@" ? probeRef.current!.mentionPopup.command : probeRef.current!.channelRefPopup.command).toBeTypeOf("function"))
    await act(async () => { renderer.rerender(<Harness {...props} probeRef={probeRef} channel="next" draftKey="next" autoFocus />) })
    expect(editor.getText()).toBe(trigger)
    expect(probeRef.current!.mentionPopup.command).toBeNull()
    expect(probeRef.current!.channelRefPopup.command).toBeNull()
    await type(editor, trigger === "@" ? "a" : "g")
    await waitFor(() => expect(trigger === "@" ? probeRef.current!.mentionPopup.command : probeRef.current!.channelRefPopup.command).toBeTypeOf("function"))
    expect(readComposerDraft("viewer:next")).toEqual(editor.getJSON())
  })

  it.each([false, true])("clears a restored @ with selectionchange first: %s", async (selectionChangeFirst) => {
    const probeRef: Probe = { current: null }
    const draftKey = `native-clear-${selectionChangeFirst}`
    const draft = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "@" }] }] }
    writeComposerDraft(`viewer:${draftKey}`, draft)
    render(<Harness {...props} probeRef={probeRef} draftKey={draftKey} autoFocus />)
    const editor = await editorOf(probeRef)
    await waitFor(() => expect(editor.isFocused).toBe(true))
    expect(editor.getJSON()).toEqual(draft)
    expect(probeRef.current!.mentionPopup.command).toBeNull()

    let observation: object = {}
    act(() => {
      const selection = document.getSelection()!
      const range = document.createRange()
      range.selectNodeContents(editor.view.dom)
      selection.removeAllRanges()
      selection.addRange(range)
      const before = {
        nativeText: selection.toString(), nativeCollapsed: selection.isCollapsed,
        modelSelection: editor.state.selection.toJSON(),
        document: editor.getJSON(), domText: editor.view.dom.textContent,
      }
      if (selectionChangeFirst) document.dispatchEvent(new Event("selectionchange"))
      const beforeKeySelection = editor.state.selection.toJSON()
      const deletion = new KeyboardEvent("keydown", {
        key: "Delete", code: "Delete", bubbles: true, cancelable: true,
      })
      Object.defineProperty(deletion, "keyCode", { value: 46 })
      editor.view.dom.dispatchEvent(deletion)
      observation = {
        selectionChangeFirst, before, beforeKeySelection,
        after: {
          modelSelection: editor.state.selection.toJSON(),
          document: editor.getJSON(), domText: editor.view.dom.textContent,
          isEmpty: editor.isEmpty, draft: readComposerDraft(`viewer:${draftKey}`),
          defaultPrevented: deletion.defaultPrevented,
        },
      }
    })
    expect(observation).toEqual({
      selectionChangeFirst,
      before: {
        nativeText: "@", nativeCollapsed: false,
        modelSelection: { type: "text", anchor: 2, head: 2 },
        document: draft, domText: "@",
      },
      beforeKeySelection: selectionChangeFirst
        ? { type: "text", anchor: 1, head: 2 }
        : { type: "text", anchor: 2, head: 2 },
      after: {
        modelSelection: { type: "text", anchor: 1, head: 1 },
        document: { type: "doc", content: [{ type: "paragraph" }] }, domText: "",
        isEmpty: true, draft: null, defaultPrevented: true,
      },
    })
    expect(probeRef.current!.mentionPopup.command).toBeNull()
    await type(editor, "@")
    await waitFor(() => expect(probeRef.current!.mentionPopup.command).toBeTypeOf("function"))
    expect(editor.getText()).toBe("@")
    expect(readComposerDraft(`viewer:${draftKey}`)).toEqual(editor.getJSON())
  })

  it.each([
    ["Delete", false], ["Delete", true], ["Backspace", false], ["Backspace", true],
  ] as const)("deletes only the native partial range with %s, reversed: %s", async (key, reversed) => {
    const probeRef: Probe = { current: null }
    render(<Harness {...props} probeRef={probeRef} draftKey="native-partial" />)
    const editor = await editorOf(probeRef)
    await type(editor, "left@right")
    let result: object = {}
    act(() => {
      const text = editor.view.dom.querySelector("p")!.firstChild!
      const selection = document.getSelection()!
      selection.setBaseAndExtent(text, reversed ? 5 : 4, text, reversed ? 4 : 5)
      const before = {
        nativeText: selection.toString(), modelSelection: editor.state.selection.toJSON(),
      }
      const deletion = dispatchDeletion(editor, key)
      result = {
        before, text: editor.getText(), domText: editor.view.dom.textContent,
        modelSelection: editor.state.selection.toJSON(),
        draft: readComposerDraft("viewer:native-partial"), defaultPrevented: deletion.defaultPrevented,
      }
    })
    expect(result).toEqual({
      before: { nativeText: "@", modelSelection: { type: "text", anchor: 11, head: 11 } },
      text: "leftright", domText: "leftright", modelSelection: { type: "text", anchor: 5, head: 5 },
      draft: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "leftright" }] }] },
      defaultPrevented: true,
    })
  })

  it.each(["Delete", "Backspace"] as const)("keeps collapsed %s on the existing native path", async (key) => {
    const probeRef: Probe = { current: null }
    const draft = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "@" }] }] }
    writeComposerDraft("viewer:native-caret", draft)
    render(<Harness {...props} probeRef={probeRef} draftKey="native-caret" autoFocus />)
    const editor = await editorOf(probeRef)
    await waitFor(() => expect(editor.isFocused).toBe(true))
    let result: object = {}
    act(() => {
      const native = document.getSelection()!
      const text = editor.view.dom.querySelector("p")!.firstChild!
      native.collapse(text, 1)
      const deletion = dispatchDeletion(editor, key)
      result = {
        nativeCollapsed: native.isCollapsed, modelSelection: editor.state.selection.toJSON(),
        document: editor.getJSON(), draft: readComposerDraft("viewer:native-caret"),
        defaultPrevented: deletion.defaultPrevented,
      }
    })
    expect(result).toEqual({
      nativeCollapsed: true, modelSelection: { type: "text", anchor: 2, head: 2 },
      document: draft, draft, defaultPrevented: key === "Delete",
    })
  })

  it("does not import an external native range into the focused composer", async () => {
    const probeRef: Probe = { current: null }
    render(<><div data-testid="native-external-range">external</div><Harness {...props} probeRef={probeRef} draftKey="native-external" /></>)
    const editor = await editorOf(probeRef)
    await type(editor, "@")
    let result: object = {}
    act(() => {
      const range = document.createRange()
      range.selectNodeContents(screen.getByTestId("native-external-range"))
      const selection = document.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      const focusedBefore = editor.view.hasFocus()
      dispatchDeletion(editor, "Delete")
      result = {
        focusedBefore, nativeText: selection.toString(), text: editor.getText(),
        modelSelection: editor.state.selection.toJSON(), draft: readComposerDraft("viewer:native-external"),
      }
    })
    expect(result).toEqual({
      focusedBefore: true, nativeText: "external", text: "@",
      modelSelection: { type: "text", anchor: 2, head: 2 }, draft: editor.getJSON(),
    })
  })

  it.each(["blurred", "readonly"] as const)("does not import a native range into a %s composer", async (kind) => {
    const probeRef: Probe = { current: null }
    const draft = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "@" }] }] }
    writeComposerDraft("viewer:native-ineligible", draft)
    render(<Harness {...props} probeRef={probeRef} draftKey="native-ineligible" autoFocus />)
    const editor = await editorOf(probeRef)
    await waitFor(() => expect(editor.isFocused).toBe(true))
    let result: object = {}
    act(() => {
      if (kind === "blurred") editor.view.dom.blur()
      else editor.setEditable(false)
      const range = document.createRange()
      range.selectNodeContents(editor.view.dom)
      const native = document.getSelection()!
      native.removeAllRanges()
      native.addRange(range)
      const eligibleBefore = editor.view.hasFocus() && editor.view.editable
      dispatchDeletion(editor, "Delete")
      result = {
        eligibleBefore, nativeText: native.toString(), modelSelection: editor.state.selection.toJSON(),
        document: editor.getJSON(), draft: readComposerDraft("viewer:native-ineligible"),
      }
    })
    expect(result).toEqual({
      eligibleBefore: false, nativeText: "@", modelSelection: { type: "text", anchor: 2, head: 2 },
      document: draft, draft,
    })
  })

  it.each([false, true])("does not reconcile native ranges during IME, view composing: %s", async (viewComposing) => {
    const probeRef: Probe = { current: null }
    render(<Harness {...props} probeRef={probeRef} draftKey="native-ime" />)
    const editor = await editorOf(probeRef)
    await type(editor, "@")
    let result: object = {}
    act(() => {
      if (viewComposing) fireEvent.compositionStart(editor.view.dom)
      const range = document.createRange()
      range.selectNodeContents(editor.view.dom)
      const native = document.getSelection()!
      native.removeAllRanges()
      native.addRange(range)
      const composingBefore = editor.view.composing
      dispatchDeletion(editor, "Delete", { isComposing: true })
      result = {
        composingBefore, nativeText: native.toString(), text: editor.getText(),
        modelSelection: editor.state.selection.toJSON(), draft: readComposerDraft("viewer:native-ime"),
      }
      if (viewComposing) fireEvent.compositionEnd(editor.view.dom)
    })
    expect(result).toEqual({
      composingBefore: viewComposing, nativeText: "@", text: "@",
      modelSelection: { type: "text", anchor: 2, head: 2 }, draft: editor.getJSON(),
    })
  })

  it.each(["node", "all"] as const)("leaves ordinary %s selection deletion with the installed keymap", async (kind) => {
    const probeRef: Probe = { current: null }
    render(<Harness {...props} probeRef={probeRef} draftKey="native-framework-selection" />)
    const editor = await editorOf(probeRef)
    await act(async () => {
      editor.view.dom.focus()
      editor.commands.setContent({ type: "doc", content: [{ type: "paragraph", content: kind === "node"
        ? [{ type: "mention", attrs: { id: ada.id, label: "Ada#0001" } }]
        : [{ type: "text", text: "@" }] }] })
      if (kind === "node") editor.commands.setNodeSelection(1)
      else editor.commands.selectAll()
    })
    let result: object = {}
    act(() => {
      const range = document.createRange()
      range.selectNodeContents(editor.view.dom)
      const native = document.getSelection()!
      native.removeAllRanges()
      native.addRange(range)
      const selectionTypeBefore = editor.state.selection.toJSON().type
      const deletion = dispatchDeletion(editor, "Delete")
      result = {
        selectionTypeBefore, document: editor.getJSON(), domText: editor.view.dom.textContent,
        isEmpty: editor.isEmpty, draft: readComposerDraft("viewer:native-framework-selection"),
        defaultPrevented: deletion.defaultPrevented,
      }
    })
    expect(result).toEqual({
      selectionTypeBefore: kind, document: { type: "doc", content: [{ type: "paragraph" }] },
      domText: "", isEmpty: true, draft: null, defaultPrevented: true,
    })
  })

  it("clears the selected trigger with the current mention popup open", async () => {
    const probeRef: Probe = { current: null }
    render(<Harness {...props} probeRef={probeRef} draftKey="native-popup" />)
    const editor = await editorOf(probeRef)
    await type(editor, "@a")
    await screen.findByTestId("community-mention-option-member-ada")
    act(() => {
      const range = document.createRange()
      range.selectNodeContents(editor.view.dom)
      const native = document.getSelection()!
      native.removeAllRanges()
      native.addRange(range)
      const deletion = dispatchDeletion(editor, "Delete")
      expect(deletion.defaultPrevented).toBe(true)
    })
    expect(editor.isEmpty).toBe(true)
    expect(editor.view.dom.textContent).toBe("")
    expect(readComposerDraft("viewer:native-popup")).toBeNull()
    expect(probeRef.current!.mentionPopup.command).toBeNull()
    expect(screen.queryByTestId("community-mention-popup")).toBeNull()
  })

  it.each(["altKey", "ctrlKey", "metaKey", "shiftKey"] as const)("keeps %s Delete on the original path", async (modifier) => {
    const probeRef: Probe = { current: null }
    const draft = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "@" }] }] }
    writeComposerDraft("viewer:native-modified", draft)
    render(<Harness {...props} probeRef={probeRef} draftKey="native-modified" autoFocus />)
    const editor = await editorOf(probeRef)
    await waitFor(() => expect(editor.isFocused).toBe(true))
    let result: object = {}
    act(() => {
      const range = document.createRange()
      range.selectNodeContents(editor.view.dom)
      const native = document.getSelection()!
      native.removeAllRanges()
      native.addRange(range)
      dispatchDeletion(editor, "Delete", { [modifier]: true })
      result = {
        nativeText: native.toString(), modelSelection: editor.state.selection.toJSON(),
        document: editor.getJSON(), draft: readComposerDraft("viewer:native-modified"),
      }
    })
    expect(result).toEqual({
      nativeText: "@", modelSelection: { type: "text", anchor: 2, head: 2 }, document: draft, draft,
    })
  })

  it.each(["RangeError", "TypeError"] as const)("declines invalid mapping but exposes an unexpected %s", async (kind) => {
    const probeRef: Probe = { current: null }
    const draft = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "@" }] }] }
    writeComposerDraft("viewer:native-mapping", draft)
    render(<Harness {...props} probeRef={probeRef} draftKey="native-mapping" autoFocus />)
    const editor = await editorOf(probeRef)
    await waitFor(() => expect(editor.isFocused).toBe(true))
    const failure = kind === "RangeError" ? new RangeError("invalid native position") : new TypeError("unexpected mapping failure")
    vi.spyOn(editor.view, "posAtDOM").mockImplementation(() => { throw failure })
    let reported: unknown
    const onError = (event: ErrorEvent) => { reported = event.error; event.preventDefault() }
    window.addEventListener("error", onError)
    try {
      act(() => {
        const range = document.createRange()
        range.selectNodeContents(editor.view.dom)
        const native = document.getSelection()!
        native.removeAllRanges()
        native.addRange(range)
        dispatchDeletion(editor, "Delete")
      })
      expect(reported).toBe(kind === "RangeError" ? undefined : failure)
      expect(editor.state.selection.toJSON()).toEqual({ type: "text", anchor: 2, head: 2 })
      expect(editor.getJSON()).toEqual(draft)
      expect(readComposerDraft("viewer:native-mapping")).toEqual(draft)
    } finally {
      window.removeEventListener("error", onError)
    }
  })

  it("clear then one @ stays one @ and persists current JSON", async () => {
    const probeRef: Probe = { current: null }, handle = createRef<ComposerHandle>()
    writeComposerDraft("viewer:clear", { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "@" }] }] })
    render(<Harness {...props} probeRef={probeRef} handle={handle} draftKey="clear" />)
    const editor = await editorOf(probeRef)
    await act(async () => { handle.current!.focusEditor() })
    await waitFor(() => expect(editor.isFocused).toBe(true))
    await act(async () => { editor.commands.clearContent() })
    expect(editor.isEmpty).toBe(true)
    expect(readComposerDraft("viewer:clear")).toBeNull()
    await type(editor, "@")
    await waitFor(() => expect(probeRef.current!.mentionPopup.command).toBeTypeOf("function"))
    expect(editor.getText()).toBe("@")
    expect(readComposerDraft("viewer:clear")).toEqual(editor.getJSON())
  })

  it("destroy clears the visible suggestion without dispatch to the dying view", async () => {
    const probeRef: Probe = { current: null }
    const renderer = render(<Harness {...props} probeRef={probeRef} />)
    const editor = await editorOf(probeRef)
    await type(editor, "@")
    await waitFor(() => expect(probeRef.current!.mentionPopup.command).toBeTypeOf("function"))
    const dispatch = vi.spyOn(editor.view, "dispatch")
    await act(async () => { editor.destroy() })
    expect(dispatch).not.toHaveBeenCalled()
    expect(probeRef.current!.mentionPopup.command).toBeNull()
    expect(probeRef.current!.channelRefPopup.command).toBeNull()
    renderer.unmount()
  })

  it.each(["@", "/"])("keeps the exact same mounted %s popup DOM node across keystrokes without unmount/remount", async (trigger) => {
    const probeRef: Probe = { current: null }
    const view = render(<Harness {...props} probeRef={probeRef} />)
    const editor = await editorOf(probeRef)
    const popupTestId = trigger === "@" ? "community-mention-popup" : "community-channel-ref-popup"
    await type(editor, trigger === "@" ? "@a" : "/g")
    const firstPopupNode = await screen.findByTestId(popupTestId)
    const firstGetRect = trigger === "@"
      ? probeRef.current!.mentionPopup.getRect
      : probeRef.current!.channelRefPopup.getRect
    expect(firstGetRect).toBeTypeOf("function")

    for (const ch of trigger === "@" ? ["d", "a"] : ["e", "n"]) {
      await type(editor, ch)
      expect(screen.getByTestId(popupTestId)).toBe(firstPopupNode)
      const currentGetRect = trigger === "@"
        ? probeRef.current!.mentionPopup.getRect
        : probeRef.current!.channelRefPopup.getRect
      expect(currentGetRect).toBe(firstGetRect)
    }
    view.unmount()
  })

  it("prevents Escape from bubbling to parent modals when dismissing a loading/empty suggestion popup", async () => {
    const probeRef: Probe = { current: null }
    const accept = vi.fn(() => true)
    const search = vi.fn()
    const onParentKeyDown = vi.fn()
    const view = render(
      <div onKeyDown={onParentKeyDown}>
        <Harness
          {...props}
          probeRef={probeRef}
          members={[]}
          channelRefCandidates={[]}
          mentionCandidates={{ loading: true, failed: false, search, searchQuery: "", searchStatus: "loading" }}
          channelRefCandidateSource={{ loading: false, failed: false }}
          onAcceptSend={accept}
        />
      </div>,
    )
    const editor = await editorOf(probeRef)
    await type(editor, "@al")
    await waitFor(() => expect(probeRef.current!.mentionPopup.command).toBeTypeOf("function"))

    const escEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
    await act(async () => { editor.view.dom.dispatchEvent(escEvent) })
    expect(escEvent.defaultPrevented).toBe(true)
    expect(onParentKeyDown).not.toHaveBeenCalled()
    expect(accept).not.toHaveBeenCalled()
    expect(probeRef.current!.mentionPopup.command).toBeNull()
    view.unmount()
  })

  it("clears stale editor content when draftKey switches to an empty scope and suppresses typing on resetAfterSubmit", async () => {
    const probeRef: Probe = { current: null }
    const handle = createRef<ComposerHandle>()
    const onTyping = vi.fn()
    const view = render(<Harness {...props} probeRef={probeRef} handle={handle} draftKey="scope-a" onTyping={onTyping} />)
    const editor = await editorOf(probeRef)
    await type(editor, "draft in A")
    expect(editor.getText()).toBe("draft in A")
    expect(onTyping).toHaveBeenCalledTimes(1)

    await act(async () => {
      view.rerender(<Harness {...props} probeRef={probeRef} handle={handle} channel="other" draftKey="scope-b-empty" onTyping={onTyping} />)
    })
    expect(editor.getText()).toBe("")
    expect(probeRef.current!.showPlaceholder).toBe(true)
    expect(probeRef.current!.sendDisabled).toBe(true)

    await type(editor, "draft in B")
    onTyping.mockClear()
    await act(async () => { handle.current!.resetAfterSubmit() })
    expect(editor.getText()).toBe("")
    expect(onTyping).not.toHaveBeenCalled()
    view.unmount()
  })

  it("keeps placeholder hidden on 1., blank lines, and whitespace while keeping sendDisabled true on non-sendable docs", async () => {
    const probeRef: Probe = { current: null }
    const accept = vi.fn(() => true)
    const view = render(<Harness {...props} probeRef={probeRef} onAcceptSend={accept} />)
    const editor = await editorOf(probeRef)
    expect(probeRef.current!.showPlaceholder).toBe(true)
    expect(probeRef.current!.sendDisabled).toBe(true)

    // Literal "1. " stays plain text, hides placeholder, enables send.
    await type(editor, "1. ")
    expect(editor.getText()).toBe("1. ")
    expect(probeRef.current!.showPlaceholder).toBe(false)
    expect(probeRef.current!.sendDisabled).toBe(false)

    // Whitespace-only hides placeholder, disables send, never calls onAcceptSend("").
    await act(async () => {
      editor.commands.setContent({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "   " }] }],
      })
    })
    expect(probeRef.current!.showPlaceholder).toBe(false)
    expect(probeRef.current!.sendDisabled).toBe(true)
    await act(async () => { probeRef.current!.onSend(); await Promise.resolve() })
    expect(accept).not.toHaveBeenCalled()

    // Single Shift+Enter (<p><br></p>) hides placeholder, disables send, never calls onAcceptSend("").
    await act(async () => { editor.commands.setContent({ type: "doc", content: [{ type: "paragraph", content: [{ type: "hardBreak" }] }] }) })
    expect(probeRef.current!.showPlaceholder).toBe(false)
    expect(probeRef.current!.sendDisabled).toBe(true)
    await act(async () => { probeRef.current!.onSend(); await Promise.resolve() })
    expect(accept).not.toHaveBeenCalled()

    // Double Shift+Enter / blank paragraphs (<p></p><p></p>) hides placeholder, disables send.
    await act(async () => { editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }, { type: "paragraph" }] }) })
    expect(probeRef.current!.showPlaceholder).toBe(false)
    expect(probeRef.current!.sendDisabled).toBe(true)
    await act(async () => { probeRef.current!.onSend(); await Promise.resolve() })
    expect(accept).not.toHaveBeenCalled()

    view.unmount()
  })

  it("keeps TipTap editor focused across consecutive touch/pointerdown Send taps without blurring", async () => {
    const probeRef: Probe = { current: null }
    const sent: string[] = []
    const accept = vi.fn((markdown: string) => {
      sent.push(markdown)
      return true
    })
    function FullViewHarness(options: ComposerProps) {
      const viewProps = useComposerController(options, null)
      useLayoutEffect(() => { probeRef.current = viewProps }, [viewProps])
      return <ComposerView {...viewProps} />
    }
    const view = render(<FullViewHarness {...props} onAcceptSend={accept} />)
    const editor = await editorOf(probeRef)
    const sendButton = view.getByTestId(tid.composerSend) as HTMLButtonElement
    const onBlur = vi.fn()
    editor.view.dom.addEventListener("blur", onBlur)

    const tapSend = async () => {
      const pointerDown = new PointerEvent("pointerdown", {
        pointerType: "touch",
        isPrimary: true,
        button: 0,
        bubbles: true,
        cancelable: true,
      })
      const mouseDown = new MouseEvent("mousedown", {
        button: 0,
        bubbles: true,
        cancelable: true,
      })
      await act(async () => {
        expect(fireEvent(sendButton, pointerDown)).toBe(false)
        expect(pointerDown.defaultPrevented).toBe(true)
        fireEvent.pointerUp(sendButton, { pointerType: "touch", isPrimary: true, button: 0 })
        expect(fireEvent(sendButton, mouseDown)).toBe(false)
        expect(mouseDown.defaultPrevented).toBe(true)
        fireEvent.mouseUp(sendButton, { button: 0 })
        fireEvent.click(sendButton)
        await Promise.resolve()
        await Promise.resolve()
      })
    }

    await type(editor, "First consecutive message")
    expect(document.activeElement).toBe(editor.view.dom)
    expect(editor.isFocused).toBe(true)
    expect(sendButton.disabled).toBe(false)

    await tapSend()

    expect(sent).toEqual(["First consecutive message"])
    expect(editor.getText()).toBe("")
    expect(sendButton.disabled).toBe(true)
    expect(document.activeElement).toBe(editor.view.dom)
    expect(editor.isFocused).toBe(true)
    expect(onBlur).not.toHaveBeenCalled()

    // Immediately insert the next message without re-focusing the editor.
    await act(async () => {
      editor.commands.insertContent("Second consecutive message")
    })
    expect(sendButton.disabled).toBe(false)

    await tapSend()

    expect(sent).toEqual(["First consecutive message", "Second consecutive message"])
    expect(editor.getText()).toBe("")
    expect(sendButton.disabled).toBe(true)
    expect(document.activeElement).toBe(editor.view.dom)
    expect(editor.isFocused).toBe(true)
    expect(onBlur).not.toHaveBeenCalled()

    editor.view.dom.removeEventListener("blur", onBlur)
    view.unmount()
  })

  it("pauses mention/channel-ref suggestion opening, re-ranking, and remote search during IME composition", async () => {
    const search = vi.fn()
    const probeRef: Probe = { current: null }
    const view = render(
      <Harness
        {...props}
        probeRef={probeRef}
        mentionCandidates={{ loading: false, failed: false, search, searchQuery: "", searchStatus: "ready" }}
      />,
    )
    const editor = await editorOf(probeRef)

    // Typing @ or / while composing does not open a suggestion popup mid-composition.
    const setComposing = (value: boolean) => {
      Object.defineProperty(editor.view, "composing", { configurable: true, get: () => value })
    }
    try {
      setComposing(true)
      await act(async () => {
        editor.commands.insertContent("@a")
      })
      expect(probeRef.current!.mentionPopup.command).toBeNull()
      expect(search).not.toHaveBeenCalled()

      await act(async () => {
        editor.commands.clearContent()
        editor.commands.insertContent("/g")
      })
      expect(probeRef.current!.channelRefPopup.command).toBeNull()

      // When @ popup is already open, composing updates pause remote search and re-ranking until compositionend.
      setComposing(false)
      await act(async () => { editor.commands.clearContent() })
      await type(editor, "@a")
      await screen.findByTestId("community-mention-option-member-ada")
      search.mockClear()

      setComposing(true)
      await act(async () => {
        editor.commands.insertContent("ni")
      })
      expect(search).not.toHaveBeenCalled()
      expect(probeRef.current!.mentionPopup.query).toBe("a")

      setComposing(false)
      await act(async () => {
        editor.commands.insertContent("x")
      })
      await waitFor(() => expect(search).toHaveBeenCalled())
    } finally {
      Reflect.deleteProperty(editor.view, "composing")
      view.unmount()
    }
  })
})
