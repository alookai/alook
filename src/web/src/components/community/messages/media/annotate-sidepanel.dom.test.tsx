import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { TooltipProvider } from "@/components/ui/tooltip"
import { DesktopSlotContext } from "@/contexts/community/desktop-tabs"
import type { HtmlPreviewAnnotatePick, useHtmlPreviewBridge } from "@/hooks/community/use-html-preview-bridge"
import { readComposerDraft } from "@/lib/community/messages/composer-draft"
import { registerSlotComposer } from "@/lib/community/messages/slot-composer"
import { MessageBody } from "../markdown/message-body"
import { MessagePaneNavigationProvider } from "../message-pane-navigation"

const m = vi.hoisted(() => ({
  track: vi.fn(), openExt: vi.fn(async (_u: string, _o?: unknown) => {}), invoke: vi.fn(),
  copy: vi.fn(async (_t: string, o?: { onSuccess?: () => void; onError?: () => void }) => (o?.onSuccess?.(), true)),
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
  bridgeCalls: vi.fn(), registry: vi.fn<() => unknown>(() => null),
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
vi.mock("@/lib/external-link", async (orig) => ({
  ...(await orig<object>()), openExternalLink: (u: string, o?: unknown) => m.openExt(u, o),
}))
vi.mock("@/lib/community-db/projections", async (orig) => ({
  ...(await orig<object>()), useOptionalCommunityDbRegistry: () => m.registry(),
}))
vi.mock("@/hooks/community/use-html-preview-bridge", async (orig) => ({
  ...(await orig<object>()),
  useHtmlPreviewBridge: (opts: unknown) => (m.bridgeCalls(opts), {
    attempt: 0, status: "ready", showLoadingSpinner: false, themeApplied: true,
    frameColorScheme: "light", handleFrameLoad: vi.fn(), error: false, retry: vi.fn(),
  }),
}))

import {
  AnnotateSidepanelShell, computeAnnotatePopoverPosition, formatAnnotateTarget,
} from "./annotate-sidepanel-shell"
import { LocalhostSidepanelPane } from "./localhost-sidepanel-pane"

type BridgeCall = Partial<Parameters<typeof useHtmlPreviewBridge>[0]>
const latestBridge = () => (m.bridgeCalls.mock.calls.at(-1)?.[0] ?? {}) as BridgeCall
const makeSession = (id = "sess_1", port = 49152, path = "/app") => ({
  sessionId: id, proxyUrl: `http://127.0.0.1:${port}${path}`, proxyOrigin: `http://127.0.0.1:${port}`,
  targetUrl: `http://localhost:3000${path}`, bridgeToken: `tok_${id}`,
})
const unsubs: Array<() => void> = []
const registerSlot = (channelId: string | null = "ch_same", slot = "home") => {
  const quotes: Array<Record<string, unknown>> = []
  let unsub!: () => void
  act(() => { unsub = registerSlotComposer(slot, { channelId, insertQuote: (q) => (quotes.push(q), true) }) })
  unsubs.push(() => act(() => { unsub() }))
  return quotes
}
const HtmlPaneHarness = (props: {
  sourceMessageId?: string | null; sourceMessageSeq?: number | null; sourceChannelId?: string | null
}) => (
  <AnnotateSidepanelShell
    targetRef="attachment:att_42" telemetrySurface="html_sidepanel"
    resetKey="https://preview.alook.page/_att/token" canAnnotate {...props}
  >
    {(b) => (m.bridgeCalls(b), <div data-testid="mock-html-frame" data-annotating={String(b.annotating)} />)}
  </AnnotateSidepanelShell>
)
const renderInPane = (pane: React.ReactNode, opts: { slot?: string | null; onOuterEscape?: () => void } = {}) =>
  render(
    <DesktopSlotContext.Provider value={opts.slot ?? null}>
      <div
        data-desktop-side-pane=""
        onKeyDown={(e) => { if (e.key === "Escape" && !e.defaultPrevented) opts.onOuterEscape?.() }}
      >
        {pane}
      </div>
    </DesktopSlotContext.Provider>,
  )
const expectAlert = (msg: string) => waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(msg))
const firePick = (pick: HtmlPreviewAnnotatePick) => act(() => { latestBridge().onAnnotatePick?.(pick) })
const clickBtn = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }))
const noteInput = () => screen.getByRole("textbox", { name: "Note for selected element" })
const frameEl = () => document.querySelector("iframe")!
const annotateBtn = () => screen.getByRole("button", { name: "Annotate" })
const pickAndSubmit = (pick: HtmlPreviewAnnotatePick, comment: string, action: "enter" | string = "Add") => {
  firePick(pick)
  fireEvent.change(noteInput(), { target: { value: comment } })
  if (action === "enter") fireEvent.keyDown(noteInput(), { key: "Enter" })
  else clickBtn(action)
}
const assertCleanTelemetry = (forbidden: RegExp) => {
  for (const [evt] of m.track.mock.calls) {
    expect(parseAnalyticsEvent(evt)).not.toBeNull()
    expect(JSON.stringify(evt)).not.toMatch(forbidden)
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  m.registry.mockReturnValue(null)
})
afterEach(() => {
  act(() => {
    while (unsubs.length) unsubs.pop()?.()
  })
  vi.clearAllMocks()
})

describe("formatAnnotateTarget, popover positioning, and AnnotateSidepanelShell", () => {
  it("formats single-line attachment/localhost targets and computes clamped popover positions", () => {
    expect(formatAnnotateTarget("attachment:att_42", { tag: "button", selector: "#hero > button.cta", text: "Start" }))
      .toBe("<button> Start (#hero > button.cta · attachment:att_42)")
    expect(formatAnnotateTarget("http://localhost:3000/pricing", {
      tag: "button", selector: "#buy", text: "Save",
      components: "PricingSection > PricingCard > SaveButton", source: "src/components/PricingCard.tsx:42",
    })).toBe(
      "<button> Save (#buy · PricingSection > PricingCard > SaveButton · "
      + "src/components/PricingCard.tsx:42 · http://localhost:3000/pricing)",
    )
    expect(formatAnnotateTarget("http://localhost:80/app", { tag: "h1", selector: "main > h1", text: "" }))
      .toBe("<h1> main > h1 (http://localhost:80/app)")
    const longTarget = formatAnnotateTarget(`http://localhost:3000/${"a".repeat(200)}`, {
      tag: "div", selector: "b".repeat(180), text: "c".repeat(64),
      components: "d".repeat(160), source: "e".repeat(160),
    })
    expect(longTarget.length).toBeLessThanOrEqual(800)
    expect(longTarget.endsWith(` · http://localhost:3000/${"a".repeat(200)})`)).toBe(true)

    const [stage, frame] = [{ left: 100, top: 50, width: 420, height: 500 }, { left: 100, top: 60 }]
    expect(computeAnnotatePopoverPosition(stage, frame, { top: 40, left: 20, width: 80, height: 30 }))
      .toEqual({ top: 88, left: 8, width: 280, placement: "bottom" })
    expect(computeAnnotatePopoverPosition(stage, frame, { top: 430, left: 360, width: 50, height: 30 }))
      .toEqual({ top: 388, left: 132, width: 280, placement: "top" })
    expect(computeAnnotatePopoverPosition({ left: 0, top: 0, width: 420, height: 110 }, null, {
      top: 40, left: 10, width: 60, height: 50,
    }).placement).toBe("top")
    for (const r of [undefined, { top: 0, left: 0, width: 0, height: 0 }]) {
      expect(computeAnnotatePopoverPosition(stage, frame, r).placement).toBe("fallback")
    }
  })

  it("opens inline popover, inserts pill + plain comment immediately, stays annotating, and resolves sourceRef", () => {
    m.registry.mockReturnValue({
      collections: {
        servers: new Map([["srv_1", { name: "Alook", discriminator: "5620" }]]),
        channels: new Map([
          ["ch_parent", { id: "ch_parent", serverId: "srv_1", name: "gus-issues", type: "text" }],
          ["ch_thread", {
            id: "ch_thread", serverId: "srv_1", name: "534", type: "thread",
            parentChannelId: "ch_parent", openerSeq: 534,
          }],
          ["ch_dm", { id: "ch_dm", serverId: null, name: "dm", type: "dm" }],
        ]),
        messages: new Map(),
      },
    })
    const quotes = registerSlot("ch_thread")
    const view = renderInPane(
      <HtmlPaneHarness sourceMessageId="msg_1" sourceMessageSeq={107} sourceChannelId="ch_thread" />,
    )
    expect(annotateBtn()).toHaveAttribute("data-slot", "button")
    expect(annotateBtn()).toHaveAttribute("data-annotate-toggle", "")
    expect(document.querySelector('[data-slot="html-sidepanel-toolbar"]')?.firstElementChild?.firstElementChild)
      .toBe(annotateBtn())
    clickBtn("Annotate")
    firePick({
      id: 1, tag: "button", selector: "#buy", text: "Save",
      components: "PricingCard > SaveButton", source: "src/PricingCard.tsx:42",
      rect: { top: 40, left: 30, width: 90, height: 32 },
    })
    expect(document.querySelector('[data-slot="html-annotate-dock"]')).toBeNull()
    expect(document.querySelector('[data-slot="html-annotate-popover"] [data-slot="community-composer-base"]'))
      .not.toBeNull()
    expect(screen.getByRole("button", { name: "Add" })).toHaveAttribute("data-composer-send-size", "sm")
    expect(screen.getByRole("button", { name: "Add" })).toBeDisabled()
    fireEvent.change(noteInput(), { target: { value: "Increase contrast" } })
    fireEvent.keyDown(noteInput(), { key: "Enter" })
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(screen.getByRole("button", { name: "Done" })).toHaveAttribute("aria-pressed", "true")
    pickAndSubmit({ id: 2, tag: "h2", selector: "section > h2", text: "" }, "Tighten")
    expect(quotes).toEqual([
      {
        messageId: "msg_1", sourceRef: "/Alook#5620/gus-issues/#534#107", sourceSeq: 107, sourceChannelId: "ch_thread",
        kind: "html", preview: "<button> Save", trailingText: "Increase contrast",
        quotedText: "<button> Save (#buy · PricingCard > SaveButton · src/PricingCard.tsx:42 · attachment:att_42)",
      },
      {
        messageId: "msg_1", sourceRef: "/Alook#5620/gus-issues/#534#107", sourceSeq: 107, sourceChannelId: "ch_thread",
        kind: "html", preview: "<h2> section > h2", quotedText: "<h2> section > h2 (attachment:att_42)",
        trailingText: "Tighten",
      },
    ])
    assertCleanTelemetry(/Increase contrast|Tighten|PricingCard/)
    view.unmount()

    for (const [ch, activeCh, slot, seq, sourceRef, expectMsgId] of [
      ["ch_dm", "ch_dm", "slot_dm", 42, "#42", "msg_ch_dm"],
      ["ch_parent", "ch_thread", "slot_ch", 88, "/Alook#5620/gus-issues#88", null],
    ] as const) {
      const slotQuotes = registerSlot(activeCh, slot)
      const sub = renderInPane(
        <HtmlPaneHarness sourceMessageId={`msg_${ch}`} sourceMessageSeq={seq} sourceChannelId={ch} />, { slot },
      )
      clickBtn("Annotate")
      pickAndSubmit({ id: seq, tag: "p", selector: "p", text: "Hi" }, "Fix")
      expect(slotQuotes[0]).toMatchObject({ sourceRef, messageId: expectMsgId, trailingText: "Fix" })
      sub.unmount()
    }
  })

  it("renders sent annotation message as collapsed inline pill + plain comment (zero blockquote)", () => {
    const view = render(
      <TooltipProvider delay={0}>
        <MessagePaneNavigationProvider channelId="dm-1" jumpToSeq={vi.fn()}>
          <MessageBody
            messageId="m-sent"
            text={'[[> #42 "<button> Save (#buy · PricingCard > SaveButton · attachment:att_42)"]] Make primary'}
          />
        </MessagePaneNavigationProvider>
      </TooltipProvider>,
    )
    const pill = view.container.querySelector<HTMLElement>('[data-slot="inline-quote-pill"]')
    expect(pill).toHaveAttribute("data-source-ref", "#42")
    expect(pill).toHaveTextContent("<button> Save (#buy")
    expect(view.container.querySelector("blockquote")).toBeNull()
    expect(view.container).toHaveTextContent("Make primary")
  })

  it("supports backdrop/Cancel/Esc dismiss (ignoring IME) and clipboard fallback with copy guard", async () => {
    const onOuterEscape = vi.fn()
    let resolveCopy!: (ok: boolean) => void
    m.copy.mockImplementationOnce((_t: string, o?: { onSuccess?: () => void }) => new Promise<boolean>((r) => {
      resolveCopy = (ok) => {
        if (ok) o?.onSuccess?.()
        r(ok)
      }
    }))
    renderInPane(<HtmlPaneHarness />, { slot: "slot_readonly", onOuterEscape })
    clickBtn("Annotate")

    for (const [id, dismiss] of [
      [1, () => fireEvent.pointerDown(document.querySelector('[data-slot="html-annotate-backdrop"]')!)],
      [2, () => {
        fireEvent.keyDown(noteInput(), { key: "Escape", keyCode: 229 })
        expect(screen.getByRole("dialog")).toBeInTheDocument()
        fireEvent.keyDown(noteInput(), { key: "Escape" })
      }],
    ] as const) {
      firePick({ id, tag: "div", selector: `#card${id}`, text: "Plan" })
      dismiss()
      expect(screen.queryByRole("dialog")).toBeNull()
    }

    pickAndSubmit({ id: 4, tag: "div", selector: "#card", text: "Plan" }, "Add shadow", "Copy note")
    clickBtn("Copy note")
    expect(m.copy).toHaveBeenCalledOnce()
    expect(m.copy).toHaveBeenCalledWith(
      '[[> "<div> Plan (#card · attachment:att_42)"]] Add shadow', expect.any(Object),
    )
    await act(async () => { resolveCopy(true) })
    expect(readComposerDraft("acct_1:srv_1/ch_same")).toBeNull()

    m.copy.mockImplementationOnce(async (_t: string, o?: { onError?: () => void }) => (o?.onError?.(), false))
    pickAndSubmit({ id: 5, tag: "div", selector: "#card5", text: "" }, "Retry copy", "Copy note")
    await waitFor(() => expect(m.toast.error).toHaveBeenCalledWith("Couldn't copy note"))
    fireEvent.keyDown(noteInput(), { key: "Escape" })

    const root = document.querySelector('[data-slot="html-sidepanel-pane"]')!
    fireEvent.keyDown(root, { key: "Escape" })
    expect(onOuterEscape).not.toHaveBeenCalled()
    fireEvent.keyDown(root, { key: "Escape" })
    expect(onOuterEscape).toHaveBeenCalledOnce()
  })
})

describe("LocalhostSidepanelPane", () => {
  it("gates proxy behind confirm, shows status cue, freezes SPA URL per pick, and reloads navigated path", async () => {
    m.invoke.mockImplementation(async (cmd: string) => (cmd === "local_preview_open" ? makeSession() : undefined))
    const quotes = registerSlot("ch_same")
    const view = renderInPane(
      <LocalhostSidepanelPane
        targetUrl="http://localhost:3000/app" sourceMessageId="msg_local"
        sourceMessageSeq={9} sourceChannelId="ch_same" onClose={vi.fn()}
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
    fireEvent.load(frameEl())
    expect(annotateBtn()).toBeDisabled()
    act(() => { latestBridge().onReady?.() })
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
    pickAndSubmit({ id: 2, tag: "main", selector: "main", text: "Body" }, "Align grid")
    expect(quotes).toEqual([
      {
        messageId: "msg_local", sourceRef: null, sourceSeq: 9, sourceChannelId: "ch_same", kind: "html",
        preview: "<header> Top",
        quotedText: "<header> Top (header · http://localhost:3000/app)", trailingText: "Fix pad",
      },
      {
        messageId: "msg_local", sourceRef: null, sourceSeq: 9, sourceChannelId: "ch_same", kind: "html",
        preview: "<main> Body", quotedText: "<main> Body (main · http://localhost:3000/pricing?plan=pro)",
        trailingText: "Align grid",
      },
    ])
    clickBtn("Reload preview")
    expect(frameEl()).toHaveAttribute("src", "http://127.0.0.1:49152/pricing?plan=pro")
    expect(annotateBtn()).toBeDisabled()
    expect(typeof m.track.mock.calls.map(([e]) => e).find((e) => e.name === "local_preview.open")?.durationMs)
      .toBe("number")
    view.unmount()
    expect(m.invoke).toHaveBeenCalledWith("local_preview_close", { sessionId: "sess_1" })
    assertCleanTelemetry(/localhost|3000|tok_sess_1/)
  })

  it("handles outdated native, unreachable errors with retry, and late session unmount", async () => {
    m.invoke.mockRejectedValueOnce(new Error("Command local_preview_open not found"))
    const onClose = vi.fn()
    renderInPane(<LocalhostSidepanelPane targetUrl="http://localhost:5173/" onClose={onClose} />)
    clickBtn("Open preview")
    await waitFor(() => expect(m.openExt).toHaveBeenCalledWith("http://localhost:5173/", { tauri: true }))
    expect(onClose).toHaveBeenCalledOnce()

    m.invoke.mockRejectedValueOnce(new Error("Connection refused"))
    const view = renderInPane(<LocalhostSidepanelPane targetUrl="http://localhost:3000/" onClose={vi.fn()} />)
    fireEvent.click(view.getAllByRole("button", { name: "Open preview" }).at(-1)!)
    await expectAlert("Couldn't reach this local app.")

    m.invoke.mockRejectedValueOnce({
      code: "local_preview_limit_reached",
      message: "Too many local preview panels open (max 32)",
    })
    clickBtn("Retry")
    await expectAlert("Too many local preview panels are open. Close one and try again.")
    expect(m.track).toHaveBeenCalledWith(expect.objectContaining({
      name: "local_preview.open",
      outcome: "error",
      errorCode: "local_preview_limit_reached",
    }))

    let resolveLate!: (s: ReturnType<typeof makeSession>) => void
    m.invoke.mockImplementationOnce(() => new Promise((r) => { resolveLate = r }))
    clickBtn("Retry")
    view.unmount()
    await act(async () => { resolveLate(makeSession("sess_late", 49999, "/")) })
    expect(m.invoke).toHaveBeenCalledWith("local_preview_close", { sessionId: "sess_late" })
  })
})
