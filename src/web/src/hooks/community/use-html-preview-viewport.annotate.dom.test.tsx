import { useRef } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { cleanAnnotateField, useHtmlPreviewBridge } from "./use-html-preview-bridge"

type BridgeStateSnap = { status: string; themeApplied: boolean; error: boolean }
type HarnessProps = Partial<Omit<Parameters<typeof useHtmlPreviewBridge>[0], "mounted" | "frameRef">> & {
  onState?: (state: BridgeStateSnap) => void
}
function BridgeHarness({ onState, ...props }: HarnessProps) {
  const frameRef = useRef<HTMLIFrameElement>(null)
  const bridge = useHtmlPreviewBridge({
    mounted: true, frameUrl: props.frameUrl ?? "https://preview.alook.page/_att/token", frameRef,
    resolvedTheme: "dark", annotating: props.annotating ?? false, ...props,
  })
  onState?.({ status: bridge.status, themeApplied: bridge.themeApplied, error: bridge.error })
  return <iframe ref={frameRef} title="test-preview" data-testid="bridge-frame" onLoad={bridge.handleFrameLoad} />
}
function bindFrame(iframe: HTMLIFrameElement) {
  const postMessage = vi.fn()
  const mockWin = { postMessage } as unknown as Window
  Object.defineProperty(iframe, "contentWindow", { value: mockWin, configurable: true })
  return { mockWin, postMessage }
}
const sendMsg = (data: Record<string, unknown>, origin: string, source: Window) =>
  act(() => { window.dispatchEvent(new MessageEvent("message", { data, origin, source })) })
const pickPayload = (overrides: Record<string, unknown> = {}) => ({
  type: "alook-html-annotate-pick", id: 1, tag: "button", selector: "#ok", text: "OK", ...overrides,
})

describe("useHtmlPreviewBridge annotation security, origin/token, navigation, and cleanup", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("enforces origin==='null', source, annotating gate, sanitization, components/source, and cleanup", () => {
    const [onPick, onEscape, onReset] = [vi.fn(), vi.fn(), vi.fn()]
    const base = { onAnnotatePick: onPick, onAnnotateEscape: onEscape, onAnnotateReset: onReset }
    const view = render(<BridgeHarness {...base} annotating={false} activePinId={null} />)
    const iframe = view.getByTestId("bridge-frame") as HTMLIFrameElement
    const { mockWin, postMessage } = bindFrame(iframe)
    const otherWin = { postMessage: vi.fn() } as unknown as Window

    sendMsg({ type: "alook-html-ready" }, "null", mockWin)
    sendMsg(pickPayload(), "null", mockWin)
    sendMsg({ type: "alook-html-annotate-escape" }, "null", mockWin)
    expect(onPick).not.toHaveBeenCalled()
    expect(onEscape).not.toHaveBeenCalled()

    postMessage.mockClear()
    view.rerender(<BridgeHarness {...base} annotating={true} activePinId={1} />)
    expect(postMessage).toHaveBeenCalledWith({ type: "alook-html-annotate-mode", enabled: true }, "*")
    expect(postMessage).toHaveBeenCalledWith({ type: "alook-html-annotate-pins", activeId: 1 }, "*")

    for (const [origin, src] of [
      ["https://evil.example", mockWin], ["http://127.0.0.1:54321", mockWin], ["null", otherWin],
    ] as const) sendMsg(pickPayload(), origin, src)
    sendMsg(pickPayload({ id: 0 }), "null", mockWin)
    expect(onPick).not.toHaveBeenCalled()

    sendMsg(pickPayload({
      id: 2, tag: "  BUTTON\u0007 ", selector: "a".repeat(250), text: `Hi\u0000  ${"b".repeat(200)}`,
      components: `  PricingSection > ${"C".repeat(220)}`, source: "  src/components/PricingCard.tsx:42\u0007  ",
      rect: { top: 40, left: 24, width: 120, height: 36 },
    }), "null", mockWin)
    expect(onPick).toHaveBeenCalledWith({
      id: 2, tag: "button", selector: "a".repeat(200), text: `Hi ${"b".repeat(157)}`,
      components: `PricingSection > ${"C".repeat(183)}`, source: "src/components/PricingCard.tsx:42",
      rect: { top: 40, left: 24, width: 120, height: 36 },
    })
    sendMsg(
      pickPayload({ id: 3, components: "   \u0007 ", source: 123, rect: { top: 10, left: 10, width: -1, height: 20 } }),
      "null", mockWin,
    )
    expect(onPick).toHaveBeenLastCalledWith({ id: 3, tag: "button", selector: "#ok", text: "OK" })
    for (const k of ["components", "source", "rect"]) expect(k in (onPick.mock.calls.at(-1)?.[0] ?? {})).toBe(false)
    sendMsg({ type: "alook-html-annotate-escape" }, "null", mockWin)
    expect(onEscape).toHaveBeenCalledOnce()

    postMessage.mockClear()
    sendMsg({ type: "alook-html-ready" }, "null", mockWin)
    expect(onReset).toHaveBeenCalledOnce()
    expect(postMessage).toHaveBeenCalledWith({ type: "alook-html-annotate-mode", enabled: true }, "*")
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "alook-html-annotate-pins" }), "*")
    expect(iframe.style.transform).toBe("translateZ(0)")
    view.unmount()
    expect(iframe.style.transform).toBe("")
  })

  it("enforces origin/token, skips theme & 15s timeout, routes annotate-nav, and flushes nudge rAF", () => {
    vi.useFakeTimers()
    expect(cleanAnnotateField(null, 32)).toBe("")
    expect(cleanAnnotateField("  hello\u0007 world  ", 8)).toBe("hello wo")

    const [proxyOrigin, token] = ["http://127.0.0.1:54321", "tok_local_123"]
    const [onReady, onError, onReset, onPick, onEscape, onNavigate] = Array.from({ length: 6 }, () => vi.fn())
    const states: BridgeStateSnap[] = []
    const localProps: HarnessProps = {
      frameUrl: `${proxyOrigin}/`, expectedOrigin: proxyOrigin, targetOrigin: proxyOrigin,
      bridgeToken: token, skipReadyTimeout: true, onReady, onError, onAnnotateReset: onReset,
      onAnnotatePick: onPick, onAnnotateEscape: onEscape, onFrameNavigate: onNavigate,
      onState: (s) => states.push(s),
    }

    const view = render(<BridgeHarness {...localProps} annotating={false} />)
    const iframe = view.getByTestId("bridge-frame") as HTMLIFrameElement
    const { mockWin, postMessage } = bindFrame(iframe)

    for (const [data, origin] of [
      [{ type: "alook-html-ready", bridgeToken: token }, "null"],
      [{ type: "alook-html-ready", bridgeToken: token }, "http://127.0.0.1:9999"],
      [{ type: "alook-html-ready" }, proxyOrigin],
      [{ type: "alook-html-ready", bridgeToken: "wrong" }, proxyOrigin],
      [{ type: "alook-html-annotate-nav", bridgeToken: token, path: "//evil.com/p" }, proxyOrigin],
      [{ type: "alook-html-annotate-nav", bridgeToken: token, path: "/\\evil" }, proxyOrigin],
      [{ type: "alook-html-annotate-nav", bridgeToken: "wrong", path: "/pricing" }, proxyOrigin],
      [{ type: "alook-html-annotate-nav", bridgeToken: token, path: "/pricing" }, "null"],
    ] as const) sendMsg(data, origin, mockWin)
    expect(states.at(-1)).toEqual({ status: "loading", themeApplied: false, error: false })
    expect(onNavigate).not.toHaveBeenCalled()

    act(() => { iframe.dispatchEvent(new Event("load")) })
    expect(states.at(-1)).toEqual({ status: "ready", themeApplied: true, error: false })
    expect(onReady).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(20_000) })
    expect(onError).not.toHaveBeenCalled()

    sendMsg({ type: "alook-html-annotate-nav", bridgeToken: token, path: "/pricing?tab=1#top" }, proxyOrigin, mockWin)
    expect(onNavigate).toHaveBeenCalledWith("/pricing?tab=1#top")

    view.rerender(<BridgeHarness {...localProps} annotating={true} activePinId={5} />)
    postMessage.mockClear()
    sendMsg({ type: "alook-html-ready", bridgeToken: token, path: "/settings?tab=2#top" }, proxyOrigin, mockWin)
    expect(onReady).toHaveBeenCalledOnce()
    expect(onReset).not.toHaveBeenCalled()
    expect(onNavigate).toHaveBeenCalledWith("/settings?tab=2#top")
    expect(postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "alook-html-theme" }), expect.anything(),
    )
    expect(postMessage).toHaveBeenCalledWith(
      { type: "alook-html-annotate-mode", enabled: true, bridgeToken: token }, proxyOrigin,
    )

    onNavigate.mockClear()
    for (const path of ["//localhost:9999/admin", "/\\127.0.0.1:8080/secret"]) {
      sendMsg(pickPayload({ bridgeToken: token, path }), proxyOrigin, mockWin)
    }
    expect(onNavigate).not.toHaveBeenCalled()
    sendMsg(
      pickPayload({ id: 2, tag: "h1", selector: "#t", text: "Hi", bridgeToken: token, path: "/billing" }),
      proxyOrigin, mockWin,
    )
    sendMsg({ type: "alook-html-annotate-escape", bridgeToken: token }, proxyOrigin, mockWin)
    expect(onPick).toHaveBeenLastCalledWith({ id: 2, tag: "h1", selector: "#t", text: "Hi" })
    expect(onNavigate).toHaveBeenCalledWith("/billing")
    expect(onEscape).toHaveBeenCalledOnce()
    expect(iframe.style.transform).toBe("translateZ(0)")
    act(() => { vi.advanceTimersByTime(50) })
    expect(iframe.style.transform).toBe("")
  })
})
