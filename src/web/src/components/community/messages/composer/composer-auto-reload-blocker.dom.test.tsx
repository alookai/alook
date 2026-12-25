import { createRef, type ReactElement } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { isDocumentCleanForAutoUpdate, registerAutoReloadCleanlinessProbe } from "@/lib/business-schema-lifecycle"
import {
  buildPlainTextComposerDoc,
  clearComposerDraft,
  clearPendingComposerDrafts,
  writeComposerDraft,
} from "@/lib/community/messages/composer-draft"
import { subscribeAutoReloadBlockerChanges } from "@/lib/service-worker/auto-reload-guard"
import { Composer, type ComposerHandle, type ComposerProps } from "./composer"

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

function createEmptyDOMRectList(): DOMRectList {
  return {
    length: 0,
    item: () => null,
    [Symbol.iterator]: function* () {},
  } as DOMRectList
}

let unregisterProbe = () => {}
let originalGetClientRectsDescriptor: PropertyDescriptor | undefined
let originalGetBoundingClientRectDescriptor: PropertyDescriptor | undefined
let installedGetClientRects = false
let installedGetBoundingClientRect = false

beforeEach(() => {
  unregisterProbe = registerAutoReloadCleanlinessProbe(() => true)
  if (typeof Range !== "undefined") {
    originalGetClientRectsDescriptor = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects")
    originalGetBoundingClientRectDescriptor = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect")
    if (typeof Range.prototype.getClientRects !== "function") {
      Object.defineProperty(Range.prototype, "getClientRects", {
        configurable: true,
        writable: true,
        value: createEmptyDOMRectList,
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
  }
})

afterEach(() => {
  unregisterProbe()
  if (typeof Range !== "undefined") {
    if (installedGetClientRects) {
      if (originalGetClientRectsDescriptor) {
        Object.defineProperty(Range.prototype, "getClientRects", originalGetClientRectsDescriptor)
      } else {
        Reflect.deleteProperty(Range.prototype, "getClientRects")
      }
      installedGetClientRects = false
    }
    if (installedGetBoundingClientRect) {
      if (originalGetBoundingClientRectDescriptor) {
        Object.defineProperty(Range.prototype, "getBoundingClientRect", originalGetBoundingClientRectDescriptor)
      } else {
        Reflect.deleteProperty(Range.prototype, "getBoundingClientRect")
      }
      installedGetBoundingClientRect = false
    }
  }
  vi.restoreAllMocks()
})

describe("Composer auto-reload blocker", () => {
  it("stays clean while deferred editor is unmounted, notifies when mounted editor becomes ready, and blocks on replyingTo/quote/restoreDraft", async () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1)
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})

    const deferredRef = createRef<ComposerHandle>()
    const deferredView = renderWithQueryClient(<Composer ref={deferredRef} {...baseProps({ deferEditorMount: true })} />)
    expect(isDocumentCleanForAutoUpdate()).toBe(true)

    const observedClean: boolean[] = []
    const unsubBlocker = subscribeAutoReloadBlockerChanges(() => {
      observedClean.push(isDocumentCleanForAutoUpdate())
    })
    try {
      await act(async () => {
        deferredRef.current?.focusEditor()
        // Fail-closed window: queued pre-ready action MUST block auto-reload before editor is ready
        expect(isDocumentCleanForAutoUpdate()).toBe(false)
      })
      await waitFor(() => expect(isDocumentCleanForAutoUpdate()).toBe(true))
      expect(observedClean[0]).toBe(false)
      expect(observedClean.at(-1)).toBe(true)
    } finally {
      unsubBlocker()
      deferredView.unmount()
    }
    expect(isDocumentCleanForAutoUpdate()).toBe(true)

    const handleRef = createRef<ComposerHandle>()
    const view = renderWithQueryClient(<Composer ref={handleRef} {...baseProps()} />)
    try {
      await waitFor(() => expect(isDocumentCleanForAutoUpdate()).toBe(true))

      await act(async () => {
        view.rerender(
          <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <Composer ref={handleRef} {...baseProps({ replyingTo: { authorName: "Alice", text: "Hi" } })} />
          </QueryClientProvider>,
        )
      })
      expect(isDocumentCleanForAutoUpdate()).toBe(false)

      await act(async () => {
        view.rerender(
          <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <Composer ref={handleRef} {...baseProps()} />
          </QueryClientProvider>,
        )
      })
      await waitFor(() => expect(isDocumentCleanForAutoUpdate()).toBe(true))

      await act(async () => {
        handleRef.current?.insertQuote({ kind: "text", quotedText: "important line", preview: "important line", messageId: null, sourceRef: null })
      })
      expect(isDocumentCleanForAutoUpdate()).toBe(false)

      await act(async () => {
        handleRef.current?.resetAfterSubmit()
      })
      await waitFor(() => expect(isDocumentCleanForAutoUpdate()).toBe(true))

      await act(async () => {
        handleRef.current?.restoreDraft("restored unsent text")
      })
      expect(isDocumentCleanForAutoUpdate()).toBe(false)
    } finally {
      view.unmount()
    }
    expect(isDocumentCleanForAutoUpdate()).toBe(true)
  })

  it("allows unfocused persisted channel drafts while blocking focused drafts and unfocused forum thread bodies", async () => {
    const scheduledFrames = new Map<number, FrameRequestCallback>()
    let nextFrameId = 1
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => {
      const id = nextFrameId++
      scheduledFrames.set(id, cb)
      return id
    })
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id: number) => {
      scheduledFrames.delete(id)
    })
    const flushAnimationFrames = () => {
      while (scheduledFrames.size > 0) {
        const batch = [...scheduledFrames.entries()]
        scheduledFrames.clear()
        for (const [, cb] of batch) {
          cb(performance.now())
        }
      }
    }
    const flushPendingFocusTasks = async () => {
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, 0)
      })
      flushAnimationFrames()
    }

    const requestedDraftKey = "s1/c-persisted"
    const scopedDraftKey = `viewer:${requestedDraftKey}`
    writeComposerDraft(scopedDraftKey, buildPlainTextComposerDoc("overnight persisted draft"))

    const channelRef = createRef<ComposerHandle>()
    const channelView = renderCommunity(<Composer ref={channelRef} {...baseProps({ draftKey: requestedDraftKey })} />)
    try {
      // (a) Unfocused persisted channel draft stays clean (auto-reload allowed; draft survives in localStorage)
      await waitFor(() => expect(isDocumentCleanForAutoUpdate()).toBe(true))
      expect(channelRef.current?.isEmpty()).toBe(false)

      // (b) Focusing the channel draft blocks auto-reload; blurring notifies and transitions false -> true
      const editorEl = channelView.container.querySelector("[contenteditable='true']") as HTMLElement
      expect(editorEl).not.toBeNull()
      const observedAfterBlur: boolean[] = []
      const unsub = subscribeAutoReloadBlockerChanges(() => {
        observedAfterBlur.push(isDocumentCleanForAutoUpdate())
      })
      try {
        await act(async () => {
          channelRef.current?.focusEditor()
          fireEvent.focus(editorEl)
          await flushPendingFocusTasks()
        })
        await waitFor(() => expect(isDocumentCleanForAutoUpdate()).toBe(false))

        observedAfterBlur.length = 0
        await act(async () => {
          fireEvent.blur(editorEl)
          await flushPendingFocusTasks()
        })
        await waitFor(() => expect(isDocumentCleanForAutoUpdate()).toBe(true))
        expect(observedAfterBlur).toContain(true)
      } finally {
        unsub()
      }
    } finally {
      await act(async () => {
        await flushPendingFocusTasks()
      })
      scheduledFrames.clear()
      channelView.unmount()
      clearComposerDraft(scopedDraftKey)
      clearPendingComposerDrafts()
    }

    // (c) Unfocused forum thread body with content MUST still block even if draftKey is provided
    const forumRef = createRef<ComposerHandle>()
    const forumView = renderCommunity(
      <Composer
        ref={forumRef}
        channel="general"
        context="channel"
        members={[]}
        sendContract="deferred"
        onDeferredSubmit={() => {}}
        draftKey="s1/forum"
        mode="forumThreadBody"
      />,
    )
    try {
      await waitFor(() => expect(isDocumentCleanForAutoUpdate()).toBe(true))
      await act(async () => {
        forumRef.current?.restoreDraft("unpersisted forum body text")
        await flushPendingFocusTasks()
      })
      expect(isDocumentCleanForAutoUpdate()).toBe(false)
    } finally {
      await act(async () => {
        await flushPendingFocusTasks()
      })
      scheduledFrames.clear()
      forumView.unmount()
      clearPendingComposerDrafts()
    }
    expect(isDocumentCleanForAutoUpdate()).toBe(true)
  })
})
