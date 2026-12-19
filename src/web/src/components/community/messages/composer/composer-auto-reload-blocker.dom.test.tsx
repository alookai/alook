import { createRef, type ReactElement } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, waitFor } from "@/test/react-dom-harness"
import { isDocumentCleanForAutoUpdate, registerAutoReloadCleanlinessProbe } from "@/lib/business-schema-lifecycle"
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

let unregisterProbe = () => {}

beforeEach(() => {
  unregisterProbe = registerAutoReloadCleanlinessProbe(() => true)
})

afterEach(() => {
  unregisterProbe()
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
})
