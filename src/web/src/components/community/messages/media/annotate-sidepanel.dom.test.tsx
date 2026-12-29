import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { MAX_MESSAGE_CONTENT_LENGTH } from "@alook/shared"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { DesktopSlotContext } from "@/contexts/community/desktop-tabs"
import type { HtmlPreviewAnnotatePick, useHtmlPreviewBridge } from "@/hooks/community/use-html-preview-bridge"
import { readComposerDraft } from "@/lib/community/messages/composer-draft"
import { maxQuoteCharsForKind } from "@/lib/community/messages/quote-chip-extension"
import { registerSlotComposer } from "@/lib/community/messages/slot-composer"

const m = vi.hoisted(() => ({
  track: vi.fn(),
  copy: vi.fn(async (_text: string, opts?: { onSuccess?: () => void; onError?: () => void }) => (
    opts?.onSuccess?.(), true
  )),
  openExt: vi.fn(async (_url: string, _opts?: unknown) => {}),
  invoke: vi.fn(),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
  bridgeCalls: vi.fn(),
}))

vi.mock("sonner", () => ({ toast: m.toast }))
vi.mock("@alook/shared/mode", () => ({
  isTauri: () => true, isDesktop: () => true, isMobile: () => false,
  tauriInvoke: (cmd: string, args?: unknown) => m.invoke(cmd, args),
}))
vi.mock("@/lib/analytics-foundation", () => ({
  analyticsNowMs: () => 1000, trackAnalyticsEvent: (evt: unknown) => m.track(evt),
}))
vi.mock("@/lib/clipboard", () => ({
  copyTextWithFeedback: (t: string, o?: { onSuccess?: () => void; onError?: () => void }) => m.copy(t, o),
}))
vi.mock("@/lib/external-link", () => ({ openExternalLink: (u: string, o?: unknown) => m.openExt(u, o) }))
vi.mock("@/hooks/community/use-html-preview-bridge", async () => {
  const actual = await vi.importActual<typeof import("@/hooks/community/use-html-preview-bridge")>(
    "@/hooks/community/use-html-preview-bridge",
  )
  return {
    ...actual,
    useHtmlPreviewBridge: (opts: unknown) => (m.bridgeCalls(opts), {
      attempt: 0, status: "ready", showLoadingSpinner: false, themeApplied: true,
      frameColorScheme: "light", handleFrameLoad: vi.fn(), error: false, retry: vi.fn(),
    }),
  }
})

import { AnnotateSidepanelShell, formatAnnotateMarkdown } from "./annotate-sidepanel-shell"
import { LocalhostSidepanelPane } from "./localhost-sidepanel-pane"

type BridgeCall = Partial<Parameters<typeof useHtmlPreviewBridge>[0]>
const latestBridge = () => (m.bridgeCalls.mock.calls.at(-1)?.[0] ?? {}) as BridgeCall
const makeSession = (id = "sess_1", port = 49152, path = "/app") => ({
  sessionId: id, proxyUrl: `http://127.0.0.1:${port}${path}`, proxyOrigin: `http://127.0.0.1:${port}`,
  targetUrl: `http://localhost:3000${path}`, bridgeToken: `tok_${id}`,
})
const unsubs: Array<() => void> = []
const registerSlot = (channelId: string | null = "ch_same", slot = "home") => {
  const quotes: Array<{ messageId: string | null; kind: string; preview: string; quotedText: string }> = []
  unsubs.push(registerSlotComposer(slot, { channelId, insertQuote: (q) => (quotes.push(q), true) }))
  return quotes
}
const HtmlPaneHarness = ({ sourceMessageId = null, sourceChannelId = null }: {
  sourceMessageId?: string | null; sourceChannelId?: string | null
}) => (
  <AnnotateSidepanelShell
    targetRef="attachment:att_42" pillLabel="release-overview.html" telemetrySurface="html_sidepanel"
    resetKey="https://preview.alook.page/_att/token" canAnnotate
    sourceMessageId={sourceMessageId} sourceChannelId={sourceChannelId}
  >
    {(b) => (m.bridgeCalls(b), <div data-testid="mock-html-frame" data-annotating={String(b.annotating)} />)}
  </AnnotateSidepanelShell>
)
const renderInPane = (pane: React.ReactNode, { slot = null, onOuterEscape }: {
  slot?: string | null; onOuterEscape?: () => void
} = {}) => render(
  <DesktopSlotContext.Provider value={slot}>
    <div
      data-desktop-side-pane=""
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented) onOuterEscape?.()
      }}
    >
      {pane}
    </div>
  </DesktopSlotContext.Provider>,
)
const expectAlert = (msg: string) => waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(msg))
const firePick = (pick: HtmlPreviewAnnotatePick) => act(() => { latestBridge().onAnnotatePick?.(pick) })
const clickBtn = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }))
const noteInput = () => screen.getByLabelText("Note for selected element")
const frameEl = () => document.querySelector("iframe")!
const annotateBtn = () => screen.getByRole("button", { name: "Annotate" })
const pickAndAdd = (pick: HtmlPreviewAnnotatePick, comment: string, submit = false) => {
  firePick(pick)
  const input = noteInput()
  fireEvent.change(input, { target: { value: comment } })
  if (submit) clickBtn(/Insert into chat|Copy notes/)
  else fireEvent.keyDown(input, { key: "Enter" })
}
const assertCleanTelemetry = (forbidden: RegExp) => {
  for (const [evt] of m.track.mock.calls) {
    expect(parseAnalyticsEvent(evt)).not.toBeNull()
    expect(JSON.stringify(evt)).not.toMatch(forbidden)
  }
}

beforeEach(() => { vi.clearAllMocks() })
afterEach(() => {
  act(() => { while (unsubs.length) unsubs.pop()?.() })
  vi.clearAllMocks()
})

describe("formatAnnotateMarkdown & AnnotateSidepanelShell", () => {
  it("formats attachment:<id>, localhost paths, components/source, backticks, and 20-pick budget", () => {
    expect(formatAnnotateMarkdown("attachment:att_42", [
      { id: 1, tag: "button", selector: "#hero > button.cta", text: "Start `now`", comment: "Make larger" },
    ])).toBe("Notes on `attachment:att_42`\n1. `<button>` `#hero > button.cta` (`` Start `now` ``) — Make larger")
    expect(formatAnnotateMarkdown("http://localhost:80/app", [
      { id: 2, tag: "h1", selector: "main > h1", text: "", comment: "Tighten" },
    ])).toBe("Notes on `http://localhost:80/app`\n1. `<h1>` `main > h1` — Tighten")
    expect(formatAnnotateMarkdown("http://localhost:3000/pricing", [
      { id: 1, tag: "h1", selector: "h1", text: "", path: "/", comment: "Hero" },
      { id: 2, tag: "button", selector: "#buy", text: "", path: "/pricing", comment: "CTA" },
    ])).toBe("Notes on `http://localhost:3000`\n1. `/` `<h1>` `h1` — Hero\n2. `/pricing` `<button>` `#buy` — CTA")
    expect(formatAnnotateMarkdown("http://localhost:3000/pricing", [{
      id: 3, tag: "button", selector: "#buy", text: "Save",
      components: "PricingSection > PricingCard > SaveButton",
      source: "src/components/PricingCard.tsx:42", comment: "Make primary",
    }])).toBe(
      "Notes on `http://localhost:3000/pricing`\n1. `<button>` `#buy` "
      + "in `PricingSection > PricingCard > SaveButton` at `src/components/PricingCard.tsx:42` "
      + "(`Save`) — Make primary",
    )
    const budgeted = formatAnnotateMarkdown("http://localhost:3000/pricing", Array.from({ length: 20 }, (_, i) => ({
      id: i + 1, tag: "button", selector: `#s${i} > ${"div.card > ".repeat(15)}button.cta`,
      text: `Click ${"word ".repeat(30)}`,
      ...(i > 0 ? {
        components: `App > Page${i} > ${"Card > ".repeat(25)}SaveButton`,
        source: `src/features/billing/${"nested/".repeat(20)}PricingCard${i}.tsx:${i + 10}`,
      } : {}),
      path: i % 2 === 0 ? "/pricing?plan=enterprise" : "/checkout/confirm",
      comment: `Adjust padding for item ${i + 1}: ${"detail ".repeat(80)}`,
    })))
    expect(budgeted.length).toBeLessThanOrEqual(maxQuoteCharsForKind("html"))
    expect(budgeted.length).toBeLessThanOrEqual(MAX_MESSAGE_CONTENT_LENGTH)
    expect(budgeted).toContain("\n1. ")
    expect(budgeted).toContain("\n20. ")
  })

  it("preserves button data-slot (P1-2), dock footer (P2-3), draft across picks (P2-4), and inserts notes", () => {
    const quotes = registerSlot("ch_same")
    renderInPane(<HtmlPaneHarness sourceMessageId="msg_source" sourceChannelId="ch_same" />)
    expect(annotateBtn()).toHaveAttribute("data-slot", "button")
    expect(annotateBtn()).toHaveAttribute("data-annotate-toggle", "")
    clickBtn("Annotate")

    firePick({ id: 1, tag: "button", selector: "#hero > button.cta", text: "Start" })
    const submitBtn = screen.getByRole("button", { name: "Insert into chat" })
    expect(submitBtn).toBeDisabled()
    fireEvent.change(noteInput(), { target: { value: "Increase contrast" } })
    expect(submitBtn).toBeEnabled()
    firePick({ id: 2, tag: "h2", selector: "section > h2", text: "" })
    expect(noteInput()).toHaveValue("Increase contrast")
    fireEvent.keyDown(noteInput(), { key: "Enter" })

    firePick({ id: 2, tag: "h2", selector: "#dup", text: "Dup" })
    expect(screen.queryByLabelText("Note for selected element")).toBeNull()
    pickAndAdd({ id: 9, tag: "span", selector: "#drop", text: "" }, "Temp")
    clickBtn("Remove note 2")
    pickAndAdd({ id: 3, tag: "p", selector: "main > p", text: "Copy" }, "Tighten")
    fireEvent.keyDown(document.querySelector('[data-slot="html-sidepanel-pane"]')!, { key: "Enter", metaKey: true })

    expect(quotes).toEqual([{
      messageId: "msg_source", kind: "html", preview: "2 notes · release-overview.html",
      quotedText: "Notes on `attachment:att_42`\n1. `<h2>` `section > h2` — Increase contrast\n"
        + "2. `<p>` `main > p` (`Copy`) — Tighten",
    }])
    assertCleanTelemetry(/release-overview|Increase contrast|Tighten/)
  })

  it("supports task/* & cross-channel guards (P1-6), clipboard fallback, and copy guard (P2-2/P2-7)", async () => {
    const taskQuotes = registerSlot(null, "tab_task")
    renderInPane(<HtmlPaneHarness sourceMessageId="msg_src" sourceChannelId="ch_same" />, { slot: "tab_task" })
    clickBtn("Annotate")
    pickAndAdd({ id: 1, tag: "p", selector: "main > p", text: "Hi" }, "Fix typo", true)
    expect(taskQuotes).toEqual([{
      messageId: null, kind: "html", preview: "1 note · release-overview.html", quotedText: expect.any(String),
    }])

    let resolveCopy!: (ok: boolean) => void
    m.copy.mockImplementationOnce((_t: string, opts?: { onSuccess?: () => void }) => new Promise<boolean>((r) => {
      resolveCopy = (ok) => {
        if (ok) opts?.onSuccess?.()
        r(ok)
      }
    }))
    const view = renderInPane(<HtmlPaneHarness />, { slot: "slot_readonly" })
    fireEvent.click(view.getAllByRole("button", { name: "Annotate" }).at(-1)!)
    firePick({ id: 2, tag: "div", selector: "#card", text: "Plan" })
    fireEvent.change(noteInput(), { target: { value: "Add shadow" } })
    clickBtn("Copy notes")
    clickBtn("Copy notes")
    expect(m.copy).toHaveBeenCalledOnce()
    await act(async () => { resolveCopy(true) })
    expect(readComposerDraft("acct_1:srv_1/ch_same")).toBeNull()

    m.copy.mockImplementationOnce(async (_t: string, opts?: { onError?: () => void }) => (opts?.onError?.(), false))
    fireEvent.click(view.getAllByRole("button", { name: "Annotate" }).at(-1)!)
    pickAndAdd({ id: 3, tag: "div", selector: "#card2", text: "" }, "Retry copy", true)
    await waitFor(() => expect(m.toast.error).toHaveBeenCalledWith("Couldn't copy notes"))
  })

  it("enforces 3-level Esc priority, Clear queue, and 20-note cap while ignoring IME", () => {
    const onOuterEscape = vi.fn()
    renderInPane(<HtmlPaneHarness />, { onOuterEscape })
    clickBtn("Annotate")
    for (let i = 1; i <= 20; i += 1) {
      pickAndAdd({ id: i, tag: "li", selector: `li:nth-of-type(${i})`, text: "" }, `N${i}`)
    }
    firePick({ id: 21, tag: "li", selector: "li:last", text: "" })
    expect(m.toast).toHaveBeenCalledWith("Up to 20 notes at a time")
    clickBtn("Clear")

    pickAndAdd({ id: 30, tag: "h1", selector: "h1", text: "Title" }, "Keep this note")
    firePick({ id: 31, tag: "p", selector: "p", text: "Sub" })
    fireEvent.keyDown(noteInput(), { key: "Escape", keyCode: 229 })
    expect(noteInput()).toBeInTheDocument()
    fireEvent.keyDown(noteInput(), { key: "Escape" })
    expect(screen.queryByLabelText("Note for selected element")).toBeNull()
    const root = document.querySelector('[data-slot="html-sidepanel-pane"]')!
    fireEvent.keyDown(root, { key: "Escape" })
    expect(screen.getByText("Keep this note")).toBeInTheDocument()
    expect(onOuterEscape).not.toHaveBeenCalled()
    fireEvent.keyDown(root, { key: "Escape" })
    expect(onOuterEscape).toHaveBeenCalledOnce()
  })
})

describe("LocalhostSidepanelPane", () => {
  it("gates proxy behind confirm (P1-8), shows status cue (P1-3), tracks SPA nav & reload (P1-7)", async () => {
    m.invoke.mockImplementation(async (cmd: string) => (cmd === "local_preview_open" ? makeSession() : undefined))
    const quotes = registerSlot("ch_same")
    const view = renderInPane(
      <LocalhostSidepanelPane
        targetUrl="http://localhost:3000/app" sourceMessageId="msg_local" sourceChannelId="ch_same" onClose={vi.fn()}
      />,
    )
    expect(m.invoke).not.toHaveBeenCalled()
    expect(screen.getByText("Preview localhost:3000 in Alook?")).toBeInTheDocument()
    clickBtn("Open preview")
    await waitFor(() => expect(document.querySelector("iframe")).not.toBeNull())
    expect(frameEl()).toHaveAttribute("src", "http://127.0.0.1:49152/app")
    expect(frameEl()).toHaveAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-modals")
    expect(latestBridge()).toMatchObject({
      expectedOrigin: "http://127.0.0.1:49152", targetOrigin: "http://127.0.0.1:49152",
      bridgeToken: "tok_sess_1", skipReadyTimeout: true,
    })
    expect(screen.getByRole("status", { name: "Loading local preview" })).toBeInTheDocument()
    fireEvent.load(frameEl())
    expect(screen.queryByRole("status", { name: "Loading local preview" })).toBeNull()
    expect(annotateBtn()).toBeDisabled()
    act(() => { latestBridge().onReady?.() })
    expect(annotateBtn()).toBeEnabled()
    clickBtn("Annotate")
    expect(screen.getByText("Click any element to add a note")).toBeInTheDocument()
    firePick({ id: 1, tag: "header", selector: "header", text: "Top" })
    act(() => {
      latestBridge().onFrameNavigate?.("//localhost:9999/admin")
      latestBridge().onFrameNavigate?.("/pricing?plan=pro")
    })
    fireEvent.change(noteInput(), { target: { value: "Fix pad" } })
    fireEvent.keyDown(noteInput(), { key: "Enter" })
    expect(frameEl()).toHaveAttribute("src", "http://127.0.0.1:49152/app")
    pickAndAdd({ id: 2, tag: "main", selector: "main", text: "Body" }, "Align grid", true)
    expect(quotes).toEqual([{
      messageId: "msg_local", kind: "html", preview: "2 notes · localhost:3000/pricing?plan=pro",
      quotedText: "Notes on `http://localhost:3000`\n1. `/app` `<header>` `header` (`Top`) — Fix pad\n"
        + "2. `/pricing?plan=pro` `<main>` `main` (`Body`) — Align grid",
    }])
    clickBtn("Reload preview")
    expect(frameEl()).toHaveAttribute("src", "http://127.0.0.1:49152/pricing?plan=pro")
    expect(annotateBtn()).toBeDisabled()
    const openEvt = m.track.mock.calls.map(([e]) => e).find((e) => e.name === "local_preview.open")
    expect(typeof openEvt?.durationMs).toBe("number")
    view.unmount()
    expect(m.invoke).toHaveBeenCalledWith("local_preview_close", { sessionId: "sess_1" })
    assertCleanTelemetry(/localhost|3000|tok_sess_1/)
  })

  it("handles outdated native, max-4 limit vs unreachable errors (P2-6/P2-7), and late session unmount", async () => {
    m.invoke.mockRejectedValueOnce(new Error("Command local_preview_open not found"))
    const onClose = vi.fn()
    renderInPane(<LocalhostSidepanelPane targetUrl="http://localhost:5173/" onClose={onClose} />)
    clickBtn("Open preview")
    await waitFor(() => expect(m.openExt).toHaveBeenCalledWith("http://localhost:5173/", { tauri: true }))
    expect(onClose).toHaveBeenCalledOnce()

    m.invoke.mockRejectedValueOnce(new Error("Too many local preview sessions active (max 4)"))
    const view = renderInPane(<LocalhostSidepanelPane targetUrl="http://localhost:3000/" onClose={vi.fn()} />)
    fireEvent.click(view.getAllByRole("button", { name: "Open preview" }).at(-1)!)
    await expectAlert("Too many local preview panels open (max 4).")

    m.invoke.mockRejectedValueOnce(new Error("Connection refused"))
    clickBtn("Retry")
    await expectAlert("Couldn't reach this local server.")

    let resolveLate!: (s: ReturnType<typeof makeSession>) => void
    m.invoke.mockImplementationOnce(() => new Promise((r) => { resolveLate = r }))
    clickBtn("Retry")
    view.unmount()
    await act(async () => { resolveLate(makeSession("sess_late", 49999, "/")) })
    expect(m.invoke).toHaveBeenCalledWith("local_preview_close", { sessionId: "sess_late" })
  })
})
