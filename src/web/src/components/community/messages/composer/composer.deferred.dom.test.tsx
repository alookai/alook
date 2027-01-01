import { createRef, type ReactElement } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { toast } from "sonner"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { Composer, type ComposerHandle, type ComposerProps } from "./composer"
import { ComposerStaticShell } from "./composer-static-shell"
import { ConversationActivityContext } from "@/contexts/view-activity"
import { DesktopPaneItemContext } from "@/contexts/community/desktop-pane-context"
import { DesktopSlotContext } from "@/contexts/community/desktop-tabs"
import * as clipboard from "@/lib/clipboard"
import * as communityDbProjections from "@/lib/community-db/projections"
import {
  clearComposerDraft,
  flushComposerDraft,
  readComposerDraft,
  writeComposerDraft,
} from "@/lib/community/messages/composer-draft"
import {
  channelIdFromDraftKey,
  getActiveSlotComposer,
  registerSlotComposer,
} from "@/lib/community/messages/slot-composer"
import { tid } from "@/lib/community/testids"

function renderWithQueryClient(ui: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  })
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>)
}

type AcceptedComposerProps = Extract<ComposerProps, { sendContract: "accepted" }>

function baseProps(overrides: Partial<AcceptedComposerProps> = {}): AcceptedComposerProps {
  return {
    channel: "general",
    context: "channel",
    members: [],
    sendContract: "accepted",
    onAcceptSend: () => true,
    ...overrides,
  }
}

describe("Composer deferred mobile mount", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("skips deferral immediately when replyingTo is set", async () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1)
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})

    const view = renderWithQueryClient(
      <Composer
        {...baseProps({
          deferEditorMount: true,
          replyingTo: { authorName: "Alice", text: "Hello" },
        })}
      />,
    )

    await waitFor(() => {
      expect(view.getByTestId(tid.composerInput).querySelector('[contenteditable="true"]')).not.toBeNull()
    }, { timeout: 5_000 })
    view.unmount()
  })

  it("queues imperative handle calls while deferred and replays them once the editor is ready", async () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1)
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})

    const handleRef = createRef<ComposerHandle>()
    const view = renderWithQueryClient(
      <Composer
        ref={handleRef}
        {...baseProps({ deferEditorMount: true })}
      />,
    )

    expect(view.getByTestId(tid.composerInput).querySelector('[contenteditable="true"]')).toBeNull()

    act(() => {
      handleRef.current?.insertQuote({
        kind: "text",
        preview: "Quoted line",
        quotedText: "Quoted line",
        messageId: "m1",
      })
      handleRef.current?.insertTextAtCaret("Follow-up text")
      handleRef.current?.insertMentionAtCaret({ id: "u2", label: "Bob" })
    })

    await waitFor(() => {
      const editorEl = view.getByTestId(tid.composerInput).querySelector<HTMLElement>('[contenteditable="true"]')
      expect(editorEl).not.toBeNull()
      expect(editorEl?.textContent).toContain("Follow-up text")
      expect(editorEl?.textContent).toContain("Bob")
      expect(view.container.querySelector('[data-quote-preview="Quoted line"]')).not.toBeNull()
    })
    view.unmount()
  })

  it("reuses ComposerStaticShell with Festive Lights keycap slot parity across deferred chat, forum body, and inert Inbox shells", () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1)
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})

    // Deferred chat composer with memes enabled: interactive shell, direct-child ghost keycaps, default send keycap
    const deferredChat = renderWithQueryClient(
      <Composer
        {...baseProps({
          deferEditorMount: true,
          enableMemes: true,
        })}
      />,
    )
    const chatBase = deferredChat.container.querySelector<HTMLElement>('[data-slot="community-composer-base"]')!
    expect(chatBase).not.toBeNull()
    expect(chatBase).not.toHaveAttribute("aria-hidden")
    expect(chatBase).toHaveClass("pointer-events-auto", "bg-muted")
    expect(chatBase.querySelectorAll("button")).toHaveLength(0)
    // Festive Lights selector parity: `> [data-slot="button"][data-variant="ghost"]` for attach + memes
    const ghostKeys = chatBase.querySelectorAll(':scope > [data-slot="button"][data-variant="ghost"]')
    expect(ghostKeys).toHaveLength(2)
    // Festive Lights selector parity: `[data-slot="button"][data-variant="default"][data-composer-send-size="default"] > [data-slot="composer-send-fill"]`
    const sendKey = chatBase.querySelector('[data-slot="button"][data-variant="default"][data-composer-send-size="default"]')!
    expect(sendKey).not.toBeNull()
    expect(sendKey.querySelector(':scope > [data-slot="composer-send-fill"]')).not.toBeNull()
    deferredChat.unmount()

    // Deferred forumThreadBody: transparent, no send keycap, no memes keycap
    const deferredForum = renderWithQueryClient(
      <Composer
        channel="general"
        context="channel"
        members={[]}
        sendContract="deferred"
        onDeferredSubmit={() => {}}
        deferEditorMount
        mode="forumThreadBody"
        enableMemes
      />,
    )
    const forumBase = deferredForum.container.querySelector<HTMLElement>('[data-slot="community-composer-base"]')!
    expect(forumBase).toHaveClass("bg-transparent", "ring-0")
    expect(forumBase.querySelectorAll(':scope > [data-slot="button"][data-variant="ghost"]')).toHaveLength(1)
    expect(forumBase.querySelector('[data-composer-send-size]')).toBeNull()
    deferredForum.unmount()

    // Inert Inbox chat & inline variants: aria-hidden, pointer-events-none, zero buttons, zero testids, Festive Lights keycap parity
    const inertChat = render(<ComposerStaticShell placeholder="Reply in /general…" showSend={false} />)
    const inertChatBase = inertChat.container.querySelector<HTMLElement>('[data-slot="community-composer-base"]')!
    expect(inertChatBase).toHaveAttribute("aria-hidden", "true")
    expect(inertChatBase).toHaveClass("pointer-events-none")
    expect(inertChatBase.querySelectorAll("button")).toHaveLength(0)
    expect(inertChatBase.querySelectorAll("[data-testid]")).toHaveLength(0)
    expect(inertChatBase.querySelectorAll(':scope > [data-slot="button"][data-variant="ghost"]')).toHaveLength(1)
    expect(inertChatBase.querySelector('[data-composer-send-size]')).toBeNull()
    inertChat.unmount()

    const inertInline = render(<ComposerStaticShell variant="inline" placeholder="Reply inline…" />)
    const inertInlineBase = inertInline.container.querySelector<HTMLElement>('[data-slot="community-composer-base"]')!
    expect(inertInlineBase).toHaveAttribute("aria-hidden", "true")
    expect(inertInlineBase).toHaveClass("pointer-events-none")
    expect(inertInlineBase.querySelectorAll(':scope > [data-slot="button"][data-variant="ghost"]')).toHaveLength(0)
    expect(inertInlineBase.querySelector('[data-slot="button"][data-variant="default"][data-composer-send-size="default"]')).not.toBeNull()
    inertInline.unmount()
  })

  it("registers active slot composer, ignores inactive/sidepane composers, and copies on abandon", async () => {
    for (const [k, exp] of [
      ["srv_1/ch_1", "ch_1"], ["dm/dm_1", "dm_1"], ["task/t_1", null], ["inbox/dm_1", null], [undefined, null],
    ] as const) expect(channelIdFromDraftKey(k)).toBe(exp)
    const unsubA = registerSlotComposer("slot_lifo", { channelId: "ch_a", insertQuote: () => true })
    const unsubB = registerSlotComposer("slot_lifo", { channelId: null, insertQuote: () => true })
    expect(getActiveSlotComposer("slot_lifo")?.channelId).toBeNull()
    unsubB()
    expect(getActiveSlotComposer("slot_lifo")?.channelId).toBe("ch_a")
    unsubA()
    expect(getActiveSlotComposer("slot_lifo")).toBeNull()

    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1)
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
    vi.spyOn(communityDbProjections, "useOptionalCommunityDbRegistry").mockReturnValue(
      { accountId: "acct_test" } as ReturnType<typeof communityDbProjections.useOptionalCommunityDbRegistry>,
    )
    const copySpy = vi.spyOn(clipboard, "copyTextWithFeedback").mockResolvedValue(true)
    const [scopedKey, slot, onDraftChange, onDirty] = ["acct_test:srv_1/ch_cold", "slot_p16", vi.fn(), vi.fn()]
    clearComposerDraft(scopedKey)
    const inSlot = (el: ReactElement) => renderWithQueryClient(
      <DesktopSlotContext.Provider value={slot}>{el}</DesktopSlotContext.Provider>,
    )
    const mkQuote = (preview: string, quotedText: string, messageId: string | null) =>
      ({ kind: "html" as const, preview, quotedText, messageId })

    const view = inSlot(
      <Composer {...baseProps({ deferEditorMount: true, draftKey: "srv_1/ch_cold", onDraftChange, onDirty })} />,
    )
    expect(view.getByTestId(tid.composerInput).querySelector('[contenteditable="true"]')).toBeNull()
    const registered = getActiveSlotComposer(slot)
    expect(registered?.channelId).toBe("ch_cold")
    let dispatched = false
    act(() => {
      dispatched = registered?.insertQuote(mkQuote("<button> #go", "attachment:a1 <button> #go", "m1")) ?? false
    })
    expect(dispatched).toBe(true)
    await waitFor(() => {
      expect(view.container.querySelector('[data-quote-preview="<button> #go"]')).not.toBeNull()
    }, { timeout: 5_000 })
    flushComposerDraft(scopedKey)
    expect(onDirty).toHaveBeenCalledWith(true)
    expect(onDraftChange).toHaveBeenCalled()
    expect(JSON.stringify(readComposerDraft(scopedKey))).toContain("<button> #go")
    clearComposerDraft(scopedKey)
    view.unmount()

    const bgView = inSlot(
      <>
        <ConversationActivityContext.Provider value={false}>
          <Composer {...baseProps({ deferEditorMount: true, draftKey: "srv_1/ch_bg" })} />
        </ConversationActivityContext.Provider>
        <DesktopPaneItemContext.Provider value={{ active: true, close: () => {}, guard: () => () => {} }}>
          <Composer {...baseProps({ deferEditorMount: true, draftKey: "srv_1/ch_side" })} />
        </DesktopPaneItemContext.Provider>
      </>,
    )
    expect(getActiveSlotComposer(slot)).toBeNull()
    bgView.unmount()

    const inboxView = inSlot(
      <>
        <Composer {...baseProps({ deferEditorMount: true, draftKey: "srv_1/ch_primary" })} />
        <Composer {...baseProps({ deferEditorMount: true, draftKey: "inbox/dm_bob", disableSlotQuoteTarget: true })} />
      </>,
    )
    expect(getActiveSlotComposer(slot)?.channelId).toBe("ch_primary")
    inboxView.unmount()

    const [toastOk, toastErr] = [
      vi.spyOn(toast, "success").mockImplementation(() => ""),
      vi.spyOn(toast, "error").mockImplementation(() => ""),
    ]
    const abandonView = inSlot(<Composer {...baseProps({ deferEditorMount: true, draftKey: "srv_1/ch_abandon" })} />)
    act(() => {
      getActiveSlotComposer(slot)?.insertQuote({
        ...mkQuote("<div> #x", "attachment:lost <div> #x", null), trailingText: "Keep",
      })
      abandonView.unmount()
    })
    expect(copySpy).toHaveBeenCalledWith("attachment:lost <div> #x — Keep", expect.any(Object))
    const copyOpts = copySpy.mock.calls.at(-1)?.[1]
    copyOpts?.onSuccess?.()
    copyOpts?.onError?.(new Error("clipboard denied"))
    expect(toastOk).toHaveBeenCalledWith("Copied notes to clipboard")
    expect(toastErr).toHaveBeenCalledWith("Couldn't copy notes")
  })

  it("buffers early keystrokes typed after clicking the deferred shell and detaches once ready without hijacking external buttons", async () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1)
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
    const onAcceptSend = vi.fn(() => true)

    const view = renderWithQueryClient(
      <>
        <input aria-label="External field" />
        <button type="button">Channel item</button>
        <Composer
          {...baseProps({ deferEditorMount: true, deferEditorDelayMs: 250, onAcceptSend })}
        />
      </>,
    )

    const shell = view.getByTestId(tid.composerInput)
    const externalInput = view.getByRole("textbox", { name: "External field" })
    const externalButton = view.getByRole("button", { name: "Channel item" })
    expect(shell.querySelector('[contenteditable="true"]')).toBeNull()

    act(() => {
      fireEvent.pointerDown(shell)
      fireEvent.keyDown(externalInput, { key: "X" })
      fireEvent.keyDown(window, { key: "H" })
      fireEvent.keyDown(window, { key: "z" })
      fireEvent.keyDown(window, { key: "Backspace" })
      fireEvent.keyDown(window, { key: "i" })
      fireEvent.keyDown(window, { key: "Enter" })
    })

    await waitFor(() => {
      expect(onAcceptSend).toHaveBeenCalledWith("Hi", undefined, undefined)
    }, { timeout: 5_000 })
    onAcceptSend.mockClear()

    // Once editor is ready, capture must be detached: pressing Space/Enter on an external
    // button must never insert text into the composer or submit a draft.
    act(() => {
      externalButton.focus()
    })
    const spaceEvt = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })
    const enterEvt = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    act(() => {
      externalButton.dispatchEvent(spaceEvt)
      externalButton.dispatchEvent(enterEvt)
    })
    expect(spaceEvt.defaultPrevented).toBe(false)
    expect(enterEvt.defaultPrevented).toBe(false)
    expect(onAcceptSend).not.toHaveBeenCalled()
    const editorEl = view.getByTestId(tid.composerInput).querySelector<HTMLElement>('[contenteditable="true"]')
    expect(editorEl?.textContent ?? "").toBe("")
    view.unmount()
  })

  it("detaches early key capture on external pointerdown/focusin before mount and preserves early keystrokes alongside an existing draft", async () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1)
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
    vi.spyOn(communityDbProjections, "useOptionalCommunityDbRegistry").mockReturnValue(
      { accountId: "acct_p02" } as ReturnType<typeof communityDbProjections.useOptionalCommunityDbRegistry>,
    )

    // (a) External pointerdown/focusin disarms capture before the editor mounts
    const onSendExternal = vi.fn(() => true)
    const externalView = renderWithQueryClient(
      <>
        <button type="button">Outside action</button>
        <Composer
          {...baseProps({ deferEditorMount: true, deferEditorDelayMs: 250, onAcceptSend: onSendExternal })}
        />
      </>,
    )
    const outsideBtn = externalView.getByRole("button", { name: "Outside action" })
    act(() => {
      fireEvent.pointerDown(externalView.getByTestId(tid.composerInput))
      fireEvent.pointerDown(outsideBtn)
      outsideBtn.focus()
    })
    const spaceOnOutside = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })
    const enterOnOutside = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    act(() => {
      outsideBtn.dispatchEvent(spaceOnOutside)
      outsideBtn.dispatchEvent(enterOnOutside)
    })
    expect(spaceOnOutside.defaultPrevented).toBe(false)
    expect(enterOnOutside.defaultPrevented).toBe(false)
    expect(onSendExternal).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(externalView.getByTestId(tid.composerInput).querySelector('[contenteditable="true"]')).not.toBeNull()
    }, { timeout: 5_000 })
    expect(document.activeElement).toBe(outsideBtn)
    externalView.unmount()

    // (a2) Clicking the deferred shell inside a focusable <main tabIndex={-1}> ancestor
    // must keep capture alive when Chromium focuses <main> on mousedown, and focus editor on mount.
    const onSendInMain = vi.fn(() => true)
    const clickFocusView = renderWithQueryClient(
      <main id="community-main-content" tabIndex={-1}>
        <Composer
          {...baseProps({
            deferEditorMount: true,
            deferEditorDelayMs: 250,
            onAcceptSend: onSendInMain,
          })}
        />
      </main>,
    )
    const mainEl = clickFocusView.container.querySelector<HTMLElement>("main")!
    act(() => {
      fireEvent.pointerDown(clickFocusView.getByTestId(tid.composerInput))
      // Simulate Chromium mousedown focusing nearest focusable ancestor <main tabIndex={-1}>
      mainEl.focus()
      fireEvent.keyDown(mainEl, { key: "R" })
      fireEvent.keyDown(mainEl, { key: "e" })
      fireEvent.keyDown(mainEl, { key: "l" })
      fireEvent.keyDown(mainEl, { key: "Enter" })
    })
    await waitFor(() => {
      expect(onSendInMain).toHaveBeenCalledWith("Rel", undefined, undefined)
      const editorEl = clickFocusView
        .getByTestId(tid.composerInput)
        .querySelector<HTMLElement>('[contenteditable="true"]')
      expect(editorEl).not.toBeNull()
      expect(document.activeElement).toBe(editorEl)
    }, { timeout: 5_000 })
    clickFocusView.unmount()

    // (b) Existing draft + early keystrokes typed before editor mounts: both preserved
    const scopedDraftKey = "acct_p02:srv_1/ch_existing_draft"
    writeComposerDraft(scopedDraftKey, {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Saved draft" }] }],
    })
    try {
      const onSendDraft = vi.fn(() => true)
      const draftView = renderWithQueryClient(
        <Composer
          {...baseProps({
            deferEditorMount: true,
            deferEditorDelayMs: 250,
            draftKey: "srv_1/ch_existing_draft",
            onAcceptSend: onSendDraft,
          })}
        />,
      )
      const shell = draftView.getByTestId(tid.composerInput)
      expect(shell.querySelector('[contenteditable="true"]')).toBeNull()
      act(() => {
        fireEvent.pointerDown(shell)
        fireEvent.keyDown(window, { key: "!" })
        fireEvent.keyDown(window, { key: "2" })
      })
      await waitFor(() => {
        const editorEl = draftView.getByTestId(tid.composerInput).querySelector<HTMLElement>('[contenteditable="true"]')
        expect(editorEl).not.toBeNull()
        expect(editorEl?.textContent).toContain("Saved draft")
        expect(editorEl?.textContent).toContain("!2")
      }, { timeout: 5_000 })
      draftView.unmount()
    } finally {
      clearComposerDraft(scopedDraftKey)
    }
  })

  it("does not steal focus from an open dialog when a deferred autoFocus composer mounts", async () => {
    const view = renderWithQueryClient(
      <>
        <div role="dialog" aria-label="Quick Switcher">
          <input aria-label="Jump" />
        </div>
        <Composer
          {...baseProps({ autoFocus: true, deferEditorMount: true, deferEditorDelayMs: 0 })}
        />
      </>,
    )

    const combobox = view.getByRole("textbox", { name: "Jump" })
    act(() => {
      combobox.focus()
    })
    expect(document.activeElement).toBe(combobox)

    await waitFor(() => {
      expect(view.getByTestId(tid.composerInput).querySelector('[contenteditable="true"]')).not.toBeNull()
    }, { timeout: 5_000 })
    expect(document.activeElement).toBe(combobox)
    view.unmount()

    // Also skip autoFocus while a message selection Quote pill is active (zero getSelection() layout cost).
    const quoteView = renderWithQueryClient(
      <>
        <div data-testid={tid.messageSelectionQuotePill}>
          <button type="button">Quote</button>
        </div>
        <Composer
          {...baseProps({ autoFocus: true, deferEditorMount: true, deferEditorDelayMs: 0 })}
        />
      </>,
    )
    const quoteBtn = quoteView.getByRole("button", { name: "Quote" })
    act(() => {
      quoteBtn.focus()
    })
    await waitFor(() => {
      expect(
        quoteView.getByTestId(tid.composerInput).querySelector('[contenteditable="true"]'),
      ).not.toBeNull()
    }, { timeout: 5_000 })
    expect(document.activeElement).toBe(quoteBtn)
    quoteView.unmount()
  })

  it("pauses deferred auto-mount when paused or in an inactive desktop sidepane, while preserving retained mobile mount", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const renderComposer = (deferEditorPaused: boolean, active = true, sidePane = false) => {
      const inner = (
        <ConversationActivityContext.Provider value={active}>
          <Composer {...baseProps({ deferEditorMount: true, deferEditorDelayMs: 20, deferEditorPaused })} />
        </ConversationActivityContext.Provider>
      )
      return (
        <QueryClientProvider client={queryClient}>
          {sidePane ? (
            <DesktopPaneItemContext.Provider value={{ active, close: () => {}, guard: () => () => {} }}>
              {inner}
            </DesktopPaneItemContext.Provider>
          ) : inner}
        </QueryClientProvider>
      )
    }
    const view = render(renderComposer(true, true))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80))
    })
    expect(view.getByTestId(tid.composerInput).querySelector(".ProseMirror")).toBeNull()

    // Resuming once cold channel messages paint mounts the editor cleanly
    view.rerender(renderComposer(false, true))
    await waitFor(() => {
      expect(view.getByTestId(tid.composerInput).querySelector('[contenteditable="true"]')).not.toBeNull()
    }, { timeout: 5_000 })
    view.unmount()

    // Inactive desktop sidepane must never auto-mount its deferred editor until activated
    const inactiveSidePane = render(renderComposer(false, false, true))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80))
    })
    expect(inactiveSidePane.getByTestId(tid.composerInput).querySelector(".ProseMirror")).toBeNull()

    // Activating the desktop sidepane mounts the editor cleanly
    inactiveSidePane.rerender(renderComposer(false, true, true))
    await waitFor(() => {
      expect(inactiveSidePane.getByTestId(tid.composerInput).querySelector('[contenteditable="true"]')).not.toBeNull()
    }, { timeout: 5_000 })
    inactiveSidePane.unmount()

    // Non-sidepane retained mobile parent (inert backdrop, deferEditorPaused=false) still mounts its composer
    const retainedMobileParent = render(renderComposer(false, false, false))
    await waitFor(() => {
      expect(retainedMobileParent.getByTestId(tid.composerInput).querySelector(".ProseMirror")).not.toBeNull()
      expect(retainedMobileParent.getByTestId(tid.composerFileInput)).not.toBeNull()
    }, { timeout: 5_000 })
    retainedMobileParent.unmount()
  })

  it(
    "returns false from ComposerHandle.restoreDraft while deferred editor is unready and true once ready",
    async () => {
      const ref = createRef<ComposerHandle>()
      const pausedProps = baseProps({
        deferEditorMount: true,
        deferEditorDelayMs: 10,
        deferEditorPaused: true,
      })
      const activeProps = baseProps({
        deferEditorMount: true,
        deferEditorDelayMs: 10,
        deferEditorPaused: false,
      })
      const view = renderWithQueryClient(<Composer ref={ref} {...pausedProps} />)
      expect(ref.current?.restoreDraft("keep me", [])).toBe(false)
      view.rerender(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <Composer ref={ref} {...activeProps} />
        </QueryClientProvider>,
      )
      await waitFor(() => {
        expect(view.getByTestId(tid.composerInput).querySelector('[contenteditable="true"]')).not.toBeNull()
      }, { timeout: 5_000 })
      expect(ref.current?.restoreDraft("restored after mount", [])).toBe(true)
      view.unmount()
    },
  )

  it(
    "skips deferred autoFocus when an external non-collapsed text selection exists before any quote pill mounts",
    async () => {
      const view = renderWithQueryClient(
        <>
          <p data-testid="external-message">Highlightable message text for selection quote</p>
          <Composer
            {...baseProps({ autoFocus: true, deferEditorMount: true, deferEditorDelayMs: 0 })}
          />
        </>,
      )

      const paragraph = view.getByTestId("external-message")
      const textNode = paragraph.firstChild!
      const range = document.createRange()
      range.setStart(textNode, 0)
      range.setEnd(textNode, 13)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      expect(selection.isCollapsed).toBe(false)
      expect(selection.toString()).toBe("Highlightable")

      await waitFor(() => {
        expect(view.getByTestId(tid.composerInput).querySelector('[contenteditable="true"]')).not.toBeNull()
      }, { timeout: 5_000 })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60))
      })

      const editorEl = view.getByTestId(tid.composerInput).querySelector<HTMLElement>('[contenteditable="true"]')!
      expect(document.activeElement).not.toBe(editorEl)
      expect(window.getSelection()?.isCollapsed).toBe(false)
      expect(window.getSelection()?.toString()).toBe("Highlightable")

      // Also guard a cross-boundary selection anchored inside the editor and focused outside it.
      const crossRange = document.createRange()
      crossRange.setStart(textNode, 0)
      crossRange.setEnd(editorEl, 0)
      selection.removeAllRanges()
      selection.addRange(crossRange)
      const getSelSpy = vi.spyOn(window, "getSelection").mockReturnValue({
        isCollapsed: false,
        rangeCount: 1,
        anchorNode: editorEl,
        focusNode: textNode,
      } as unknown as Selection)
      view.rerender(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <>
            <p data-testid="external-message">Highlightable message text for selection quote</p>
            <Composer
              {...baseProps({ channel: "general-2", autoFocus: true, deferEditorMount: true, deferEditorDelayMs: 0 })}
            />
          </>
        </QueryClientProvider>,
      )
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60))
      })
      expect(document.activeElement).not.toBe(editorEl)
      getSelSpy.mockRestore()

      selection.removeAllRanges()
      view.unmount()

      // Also skip deferred autoFocus while focus rests inside the server rail scroller.
      const railView = renderWithQueryClient(
        <>
          <div data-testid={tid.serverRailScroll}>
            <button type="button">Server A</button>
          </div>
          <Composer
            {...baseProps({ autoFocus: true, deferEditorMount: true, deferEditorDelayMs: 0 })}
          />
        </>,
      )
      const railBtn = railView.getByRole("button", { name: "Server A" })
      act(() => {
        railBtn.focus()
      })
      await waitFor(() => {
        expect(railView.getByTestId(tid.composerInput).querySelector('[contenteditable="true"]')).not.toBeNull()
      }, { timeout: 5_000 })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60))
      })
      expect(document.activeElement).toBe(railBtn)
      railView.unmount()
    },
  )

  it(
    "focuses synchronously at end without scrolling or scheduling a trailing rAF focus callback when unblocked",
    async () => {
      const rafCallbacks: Array<{ id: number; cb: FrameRequestCallback; cancelled: boolean }> = []
      let nextRafId = 1
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
        const entry = { id: nextRafId++, cb, cancelled: false }
        rafCallbacks.push(entry)
        return entry.id
      })
      vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
        const entry = rafCallbacks.find((item) => item.id === id)
        if (entry) entry.cancelled = true
      })

      vi.spyOn(communityDbProjections, "useOptionalCommunityDbRegistry").mockReturnValue(
        { accountId: "acct_sync" } as ReturnType<typeof communityDbProjections.useOptionalCommunityDbRegistry>,
      )

      const scopedDraftKey = "acct_sync:srv_1/ch_sync_autofocus"
      writeComposerDraft(scopedDraftKey, {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "Existing draft" }] }],
      })

      try {
        const handleRef = createRef<ComposerHandle>()
        const view = renderWithQueryClient(
          <Composer
            ref={handleRef}
            {...baseProps({ autoFocus: true, draftKey: "srv_1/ch_sync_autofocus" })}
          />,
        )

        const editorEl = view.getByTestId(tid.composerInput).querySelector<HTMLElement>('[contenteditable="true"]')!
        expect(editorEl).not.toBeNull()
        expect(editorEl.textContent).toBe("Existing draft")
        const focusSpy = vi.spyOn(editorEl, "focus")

        // Flush the auto-focus rAF -> schedulePostFrame -> synchronous focus
        const beforeFlushCount = rafCallbacks.length
        expect(beforeFlushCount).toBeGreaterThan(0)
        await act(async () => {
          for (const entry of [...rafCallbacks]) {
            if (!entry.cancelled) entry.cb(performance.now())
          }
          await new Promise((resolve) => setTimeout(resolve, 30))
        })

        expect(document.activeElement).toBe(editorEl)
        expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
        // Zero trailing rAF scheduled by TipTap's delayedFocus() after post-frame flush
        const trailingActiveRafs = rafCallbacks.slice(beforeFlushCount).filter((entry) => !entry.cancelled)
        expect(trailingActiveRafs).toHaveLength(0)

        const sel = window.getSelection()
        expect(sel?.isCollapsed).toBe(true)
        expect(editorEl.contains(sel?.anchorNode ?? null)).toBe(true)
        expect(sel?.anchorOffset).toBe("Existing draft".length)
        act(() => {
          handleRef.current?.insertTextAtCaret("!")
        })
        expect(editorEl.textContent).toBe("Existing draft ! ")
        view.unmount()
      } finally {
        clearComposerDraft(scopedDraftKey)
      }
    },
  )
})
