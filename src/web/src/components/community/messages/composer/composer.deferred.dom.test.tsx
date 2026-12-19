import { createRef, type ReactElement } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render, waitFor } from "@/test/react-dom-harness"
import { Composer, type ComposerHandle, type ComposerProps } from "./composer"
import { ComposerStaticShell } from "./composer-static-shell"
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

  it("reuses ComposerStaticShell with Shipmas keycap slot parity across deferred chat, forum body, and inert Inbox shells", () => {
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
    // Shipmas selector parity: `> [data-slot="button"][data-variant="ghost"]` for attach + memes
    const ghostKeys = chatBase.querySelectorAll(':scope > [data-slot="button"][data-variant="ghost"]')
    expect(ghostKeys).toHaveLength(2)
    // Shipmas selector parity: `[data-slot="button"][data-variant="default"][data-composer-send-size="default"] > [data-slot="composer-send-fill"]`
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

    // Inert Inbox chat & inline variants: aria-hidden, pointer-events-none, zero buttons, zero testids, Shipmas keycap parity
    const inertChat = render(<ComposerStaticShell placeholder="Reply in /general…" showSend={false} />)
    const inertChatBase = inertChat.container.querySelector<HTMLElement>('[data-slot="community-composer-base"]')!
    expect(inertChatBase).toHaveAttribute("aria-hidden", "true")
    expect(inertChatBase).toHaveClass("pointer-events-none")
    expect(inertChatBase.querySelectorAll("button")).toHaveLength(0)
    expect(inertChatBase.querySelectorAll("[data-testid]")).toHaveLength(0)
    expect(inertChatBase.querySelectorAll(':scope > [data-slot="button"][data-variant="ghost"]')).toHaveLength(1)
    expect(inertChatBase.querySelector('[data-composer-send-size]')).toBeNull()
    inertChat.unmount()

    const inertInline = render(<ComposerStaticShell variant="inline" placeholder="Follow up in Workbench…" />)
    const inertInlineBase = inertInline.container.querySelector<HTMLElement>('[data-slot="community-composer-base"]')!
    expect(inertInlineBase).toHaveAttribute("aria-hidden", "true")
    expect(inertInlineBase).toHaveClass("pointer-events-none")
    expect(inertInlineBase.querySelectorAll(':scope > [data-slot="button"][data-variant="ghost"]')).toHaveLength(0)
    expect(inertInlineBase.querySelector('[data-slot="button"][data-variant="default"][data-composer-send-size="default"]')).not.toBeNull()
    inertInline.unmount()
  })
})
