import { createRef, type ReactElement } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render, waitFor } from "@/test/react-dom-harness"
import { Composer, type ComposerHandle, type ComposerProps } from "./composer"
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
    })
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
})
