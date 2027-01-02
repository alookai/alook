import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import * as apiClient from "@/lib/api/client"
import { ApiError } from "@/lib/errors"
import { parsePageSurfaceColor, usePageInteractiveBridge } from "./use-page-interactive-bridge"

const ALLOWED_ORIGIN = "https://art-demo.alook.page"

function makeIframeRef() {
  const postMessage = vi.fn()
  const contentWindow = { postMessage } as unknown as Window
  return {
    iframeRef: { current: { contentWindow } as unknown as HTMLIFrameElement },
    contentWindow,
    postMessage,
  }
}

describe("usePageInteractiveBridge", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("enforces strict event.origin/event.source and rejects unsupported legacy methods", async () => {
    const apiSpy = vi.spyOn(apiClient, "apiFetch")
    const { iframeRef, contentWindow, postMessage } = makeIframeRef()
    renderHook(() =>
      usePageInteractiveBridge({
        iframeRef,
        allowedOrigin: ALLOWED_ORIGIN,
        pageId: "pg_1",
        canWrite: false,
        canSend: false,
        botName: null,
        enabled: true,
      }),
    )

    window.dispatchEvent(new MessageEvent("message", {
      origin: "https://evil.example",
      source: contentWindow,
      data: { channel: "alook-page-v1", id: "r1", method: "init" },
    }))
    window.dispatchEvent(new MessageEvent("message", {
      origin: ALLOWED_ORIGIN,
      source: window,
      data: { channel: "alook-page-v1", id: "r2", method: "init" },
    }))
    expect(apiSpy).not.toHaveBeenCalled()
    expect(postMessage).not.toHaveBeenCalled()

    window.dispatchEvent(new MessageEvent("message", {
      origin: ALLOWED_ORIGIN,
      source: contentWindow,
      data: { channel: "alook-page-v1", id: "r3", method: "init" },
    }))
    expect(postMessage).toHaveBeenCalledWith(
      {
        channel: "alook-page-v1",
        id: "r3",
        ok: true,
        result: { mode: "view", pageId: "pg_1", canWrite: false, canSend: false, botName: null },
      },
      ALLOWED_ORIGIN,
    )

    window.dispatchEvent(new MessageEvent("message", {
      origin: ALLOWED_ORIGIN,
      source: contentWindow,
      data: { channel: "alook-page-v1", id: "r4", method: "state.get" },
    }))
    expect(postMessage).toHaveBeenCalledWith(
      {
        channel: "alook-page-v1",
        id: "r4",
        ok: false,
        error: { code: "UNKNOWN_METHOD", message: "Unsupported action" },
      },
      ALLOWED_ORIGIN,
    )
    expect(apiSpy).not.toHaveBeenCalled()
  })

  it("gates send behind parent confirmation, blocks concurrent payload swap with BUSY, guards reqId, and omits internal eventId", async () => {
    const { iframeRef, contentWindow, postMessage } = makeIframeRef()
    const apiSpy = vi.spyOn(apiClient, "apiFetch").mockResolvedValueOnce({ delivered: true, status: "dispatched", eventId: "bpi_99" })

    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        usePageInteractiveBridge({
          iframeRef,
          allowedOrigin: ALLOWED_ORIGIN,
          pageId: "pg_1",
          sourceMessageId: "src_1",
          canWrite: true,
          canSend: true,
          botName: "Cecilia",
          enabled,
        }),
      { initialProps: { enabled: true } },
    )

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: ALLOWED_ORIGIN,
        source: contentWindow,
        data: { channel: "alook-page-v1", id: "send1", method: "send", params: { text: "Deploy now" } },
      }))
    })
    expect(result.current.pendingSend).toEqual({ reqId: "send1", text: "Deploy now", pageId: "pg_1" })

    // Concurrent send cannot clickjack/swap pending confirmation text
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: ALLOWED_ORIGIN,
        source: contentWindow,
        data: { channel: "alook-page-v1", id: "send_hijack", method: "send", params: { text: "Delete prod DB" } },
      }))
    })
    expect(result.current.pendingSend).toEqual({ reqId: "send1", text: "Deploy now", pageId: "pg_1" })
    expect(postMessage).toHaveBeenCalledWith(
      { channel: "alook-page-v1", id: "send_hijack", ok: false, error: { code: "BUSY", message: "A message is already waiting for confirmation" } },
      ALLOWED_ORIGIN,
    )

    // Mismatched reqId is ignored
    await act(async () => { await result.current.confirmSend("wrong_id") })
    expect(apiSpy).not.toHaveBeenCalled()

    act(() => { result.current.cancelSend() })
    expect(result.current.pendingSend).toBeNull()
    expect(postMessage).toHaveBeenCalledWith(
      { channel: "alook-page-v1", id: "send1", ok: true, result: { sent: false, cancelled: true } },
      ALLOWED_ORIGIN,
    )

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: ALLOWED_ORIGIN,
        source: contentWindow,
        data: { channel: "alook-page-v1", id: "send_close", method: "send", params: { text: "Pending when closed" } },
      }))
    })
    rerender({ enabled: false })
    expect(result.current.pendingSend).toBeNull()
    expect(postMessage).toHaveBeenCalledWith(
      { channel: "alook-page-v1", id: "send_close", ok: true, result: { sent: false, cancelled: true } },
      ALLOWED_ORIGIN,
    )
    rerender({ enabled: true })

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: ALLOWED_ORIGIN,
        source: contentWindow,
        data: { channel: "alook-page-v1", id: "send2", method: "send", params: { text: "Ready to ship" } },
      }))
    })
    await act(async () => { await result.current.confirmSend("send2") })
    expect(apiSpy).toHaveBeenCalledWith(
      "/api/community/pages/pg_1/send?sourceMessageId=src_1",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ text: "Ready to ship" }) }),
    )
    expect(postMessage).toHaveBeenCalledWith(
      { channel: "alook-page-v1", id: "send2", ok: true, result: { sent: true, cancelled: false } },
      ALLOWED_ORIGIN,
    )
  })

  it("passes additive live fields in init, refreshes live.ticket via viewer-token, and aborts on unmount", async () => {
    const { iframeRef, contentWindow, postMessage } = makeIframeRef()
    const apiSpy = vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce({
        embedUrl: "https://art-demo.alook.page/_p/v1/sig/index.html",
        allowedOrigins: [ALLOWED_ORIGIN],
        expiresAt: "2026-12-31T20:00:00Z",
        isLive: true,
        liveTicket: "tkt_refreshed_1",
        viewer: { id: "u_1", name: "Gus", avatarUrl: "/a.png" },
      })
      .mockResolvedValueOnce({
        embedUrl: "https://art-demo.alook.page/_p/v1/sig/index.html",
        allowedOrigins: [ALLOWED_ORIGIN],
        expiresAt: "2026-12-31T20:05:00Z",
      })
      .mockRejectedValueOnce(new ApiError("Network down", 503))

    const { unmount } = renderHook(() =>
      usePageInteractiveBridge({
        iframeRef,
        allowedOrigin: ALLOWED_ORIGIN,
        pageId: "pg_live",
        sourceMessageId: "msg_1",
        canWrite: true,
        canSend: false,
        botName: null,
        enabled: true,
        isLive: true,
        liveTicket: "tkt_initial",
        viewer: { id: "u_1", name: "Gus", avatarUrl: "/a.png" },
      }),
    )

    window.dispatchEvent(new MessageEvent("message", {
      origin: ALLOWED_ORIGIN,
      source: contentWindow,
      data: { channel: "alook-page-v1", id: "init1", method: "init" },
    }))
    expect(postMessage).toHaveBeenCalledWith(
      {
        channel: "alook-page-v1",
        id: "init1",
        ok: true,
        result: {
          mode: "collaborate",
          pageId: "pg_live",
          canWrite: true,
          canSend: false,
          botName: null,
          isLive: true,
          liveTicket: "tkt_initial",
          viewer: { id: "u_1", name: "Gus", avatarUrl: "/a.png" },
        },
      },
      ALLOWED_ORIGIN,
    )

    // Refresh live.ticket succeeds
    window.dispatchEvent(new MessageEvent("message", {
      origin: ALLOWED_ORIGIN,
      source: contentWindow,
      data: { channel: "alook-page-v1", id: "tk1", method: "live.ticket" },
    }))
    await waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith(
        {
          channel: "alook-page-v1",
          id: "tk1",
          ok: true,
          result: {
            liveTicket: "tkt_refreshed_1",
            expiresAt: "2026-12-31T20:00:00Z",
            isLive: true,
            viewer: { id: "u_1", name: "Gus", avatarUrl: "/a.png" },
          },
        },
        ALLOWED_ORIGIN,
      )
    })
    expect(apiSpy).toHaveBeenCalledWith(
      "/api/community/pages/pg_live/viewer-token",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ sourceMessageId: "msg_1" }),
        signal: expect.any(AbortSignal),
      }),
    )

    // N-1 backend without liveTicket returns UNAVAILABLE
    window.dispatchEvent(new MessageEvent("message", {
      origin: ALLOWED_ORIGIN,
      source: contentWindow,
      data: { channel: "alook-page-v1", id: "tk2", method: "live.ticket" },
    }))
    await waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith(
        {
          channel: "alook-page-v1",
          id: "tk2",
          ok: false,
          error: { code: "UNAVAILABLE", message: "Live session unavailable" },
        },
        ALLOWED_ORIGIN,
      )
    })

    // Fetch error returns TICKET_FAILED
    window.dispatchEvent(new MessageEvent("message", {
      origin: ALLOWED_ORIGIN,
      source: contentWindow,
      data: { channel: "alook-page-v1", id: "tk3", method: "live.ticket" },
    }))
    await waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith(
        {
          channel: "alook-page-v1",
          id: "tk3",
          ok: false,
          error: {
            code: "TICKET_FAILED",
            message: m.community_channels_header_something_went_wrong(),
          },
        },
        ALLOWED_ORIGIN,
      )
    })

    // Unmount aborts in-flight live.ticket without posting after unmount
    let capturedSignal: AbortSignal | undefined
    apiSpy.mockImplementationOnce((_url, init) => {
      capturedSignal = init?.signal as AbortSignal | undefined
      return new Promise(() => {})
    })
    window.dispatchEvent(new MessageEvent("message", {
      origin: ALLOWED_ORIGIN,
      source: contentWindow,
      data: { channel: "alook-page-v1", id: "tk4", method: "live.ticket" },
    }))
    unmount()
    expect(capturedSignal?.aborted).toBe(true)
  })

  it("stabilizes listener on viewer change, coalesces live.ticket, clears pendingSend, rejects bad origin/source", async () => {
    const { iframeRef, contentWindow, postMessage } = makeIframeRef()
    const addListenerSpy = vi.spyOn(window, "addEventListener")

    let resolveTicket!: (value: unknown) => void
    let capturedSignal: AbortSignal | undefined
    const apiSpy = vi.spyOn(apiClient, "apiFetch").mockImplementation((_url, init) => {
      capturedSignal = init?.signal as AbortSignal | undefined
      return new Promise((resolve) => {
        resolveTicket = resolve
      })
    })

    const { result, rerender } = renderHook(
      (props: {
        enabled: boolean
        viewer: { id: string; name: string; avatarUrl: string | null }
      }) =>
        usePageInteractiveBridge({
          iframeRef,
          allowedOrigin: ALLOWED_ORIGIN,
          pageId: "pg_stable",
          canWrite: true,
          canSend: true,
          botName: "Alli",
          enabled: props.enabled,
          isLive: true,
          liveTicket: "tkt_v1",
          viewer: props.viewer,
        }),
      {
        initialProps: {
          enabled: true,
          viewer: { id: "u_1", name: "Gus", avatarUrl: null as string | null },
        },
      },
    )

    const initialMessageListeners = addListenerSpy.mock.calls.filter(
      ([eventName]) => String(eventName) === "message",
    ).length

    // Reject wrong origin and wrong source for live.ticket
    const foreignWindow = { postMessage: vi.fn() } as unknown as Window
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "https://evil.example",
        source: contentWindow,
        data: { channel: "alook-page-v1", id: "bad_o1", method: "live.ticket" },
      }),
    )
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: ALLOWED_ORIGIN,
        source: foreignWindow,
        data: { channel: "alook-page-v1", id: "bad_s1", method: "live.ticket" },
      }),
    )
    expect(apiSpy).not.toHaveBeenCalled()
    expect(postMessage).not.toHaveBeenCalled()

    // Start two concurrent live.ticket calls -> single-flight coalesced to 1 fetch
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: ALLOWED_ORIGIN,
        source: contentWindow,
        data: { channel: "alook-page-v1", id: "tk_a", method: "live.ticket" },
      }),
    )
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: ALLOWED_ORIGIN,
        source: contentWindow,
        data: { channel: "alook-page-v1", id: "tk_b", method: "live.ticket" },
      }),
    )
    expect(apiSpy).toHaveBeenCalledTimes(1)

    // Queue a pendingSend, then rerender with a new viewer object identity
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: ALLOWED_ORIGIN,
          source: contentWindow,
          data: {
            channel: "alook-page-v1",
            id: "send_1",
            method: "send",
            params: { text: "Check in" },
          },
        }),
      )
    })
    expect(result.current.pendingSend).toEqual({
      reqId: "send_1",
      text: "Check in",
      pageId: "pg_stable",
    })

    rerender({
      enabled: true,
      viewer: { id: "u_1", name: "Gus Updated", avatarUrl: "/new.png" },
    })
    const afterRerenderListeners = addListenerSpy.mock.calls.filter(
      ([eventName]) => String(eventName) === "message",
    ).length
    expect(afterRerenderListeners).toBe(initialMessageListeners)
    expect(capturedSignal?.aborted).toBe(false)
    expect(result.current.pendingSend).toEqual({
      reqId: "send_1",
      text: "Check in",
      pageId: "pg_stable",
    })

    // Resolve shared ticket -> both concurrent callers receive ok
    resolveTicket({
      embedUrl: `${ALLOWED_ORIGIN}/_p/v1/shared/index.html`,
      allowedOrigins: [ALLOWED_ORIGIN],
      expiresAt: "2026-12-31T21:00:00Z",
      liveTicket: "tkt_shared",
      isLive: true,
      viewer: { id: "u_1", name: "Gus Updated", avatarUrl: "/new.png" },
    })
    await waitFor(() => {
      expect(postMessage).toHaveBeenCalledWith(
        {
          channel: "alook-page-v1",
          id: "tk_a",
          ok: true,
          result: {
            liveTicket: "tkt_shared",
            expiresAt: "2026-12-31T21:00:00Z",
            isLive: true,
            viewer: { id: "u_1", name: "Gus Updated", avatarUrl: "/new.png" },
          },
        },
        ALLOWED_ORIGIN,
      )
      expect(postMessage).toHaveBeenCalledWith(
        {
          channel: "alook-page-v1",
          id: "tk_b",
          ok: true,
          result: {
            liveTicket: "tkt_shared",
            expiresAt: "2026-12-31T21:00:00Z",
            isLive: true,
            viewer: { id: "u_1", name: "Gus Updated", avatarUrl: "/new.png" },
          },
        },
        ALLOWED_ORIGIN,
      )
    })

    // Disabling runs cancelStale() and clears pendingSend cleanly (even if re-enabled)
    rerender({
      enabled: false,
      viewer: { id: "u_1", name: "Gus Updated", avatarUrl: "/new.png" },
    })
    expect(result.current.pendingSend).toBeNull()
    expect(postMessage).toHaveBeenCalledWith(
      { channel: "alook-page-v1", id: "send_1", ok: true, result: { sent: false, cancelled: true } },
      ALLOWED_ORIGIN,
    )
    rerender({
      enabled: true,
      viewer: { id: "u_1", name: "Gus Updated", avatarUrl: "/new.png" },
    })
    expect(result.current.pendingSend).toBeNull()
  })

  it("localizes live bridge error fallbacks, unknown method, send guards, and default send summary", async () => {
    const { iframeRef, contentWindow, postMessage } = makeIframeRef()
    const apiSpy = vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce({
        embedUrl: `${ALLOWED_ORIGIN}/_p/v1/sig/index.html`,
        allowedOrigins: [ALLOWED_ORIGIN],
        expiresAt: "2026-12-31T20:00:00Z",
      })
      .mockRejectedValueOnce("ticket_string_error")
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce("send_string_error")

    try {
      setLocale("zh-CN", { reload: false })
      const { result, rerender } = renderHook(
        ({ canSend }: { canSend: boolean }) =>
          usePageInteractiveBridge({
            iframeRef,
            allowedOrigin: ALLOWED_ORIGIN,
            pageId: "pg_err",
            sourceMessageId: "msg_1",
            canWrite: true,
            canSend,
            botName: null,
            enabled: true,
          }),
        { initialProps: { canSend: false } },
      )

      window.dispatchEvent(new MessageEvent("message", {
        origin: ALLOWED_ORIGIN,
        source: contentWindow,
        data: { channel: "alook-page-v1", id: "tk_none", method: "live.ticket" },
      }))
      await waitFor(() => expect(postMessage).toHaveBeenCalledWith(
        {
          channel: "alook-page-v1",
          id: "tk_none",
          ok: false,
          error: { code: "UNAVAILABLE", message: m.community_pages_bridge_session_unavailable() },
        },
        ALLOWED_ORIGIN,
      ))

      window.dispatchEvent(new MessageEvent("message", {
        origin: ALLOWED_ORIGIN,
        source: contentWindow,
        data: { channel: "alook-page-v1", id: "tk_err", method: "live.ticket" },
      }))
      await waitFor(() => expect(postMessage).toHaveBeenCalledWith(
        {
          channel: "alook-page-v1",
          id: "tk_err",
          ok: false,
          error: { code: "TICKET_FAILED", message: m.community_pages_bridge_ticket_refresh_error() },
        },
        ALLOWED_ORIGIN,
      ))

      window.dispatchEvent(new MessageEvent("message", {
        origin: ALLOWED_ORIGIN,
        source: contentWindow,
        data: { channel: "alook-page-v1", id: "s_dis", method: "send", params: { text: "Nope" } },
      }))
      expect(postMessage).toHaveBeenCalledWith(
        {
          channel: "alook-page-v1",
          id: "s_dis",
          ok: false,
          error: { code: "FORBIDDEN", message: m.community_pages_bridge_send_unavailable() },
        },
        ALLOWED_ORIGIN,
      )

      rerender({ canSend: true })

      window.dispatchEvent(new MessageEvent("message", {
        origin: ALLOWED_ORIGIN,
        source: contentWindow,
        data: { channel: "alook-page-v1", id: "s_len", method: "send", params: { text: "   " } },
      }))
      expect(postMessage).toHaveBeenCalledWith(
        {
          channel: "alook-page-v1",
          id: "s_len",
          ok: false,
          error: { code: "INVALID_ARGUMENT", message: m.community_pages_bridge_message_length() },
        },
        ALLOWED_ORIGIN,
      )

      window.dispatchEvent(new MessageEvent("message", {
        origin: ALLOWED_ORIGIN,
        source: contentWindow,
        data: { channel: "alook-page-v1", id: "u1", method: "unknown.op" },
      }))
      expect(postMessage).toHaveBeenCalledWith(
        {
          channel: "alook-page-v1",
          id: "u1",
          ok: false,
          error: { code: "UNKNOWN_METHOD", message: m.community_pages_bridge_unsupported_action() },
        },
        ALLOWED_ORIGIN,
      )

      act(() => {
        window.dispatchEvent(new MessageEvent("message", {
          origin: ALLOWED_ORIGIN,
          source: contentWindow,
          data: { channel: "alook-page-v1", id: "send_ok", method: "send", params: { text: "Done" } },
        }))
        window.dispatchEvent(new MessageEvent("message", {
          origin: ALLOWED_ORIGIN,
          source: contentWindow,
          data: { channel: "alook-page-v1", id: "send_busy", method: "send", params: { text: "Overlap" } },
        }))
      })
      expect(postMessage).toHaveBeenCalledWith(
        {
          channel: "alook-page-v1",
          id: "send_busy",
          ok: false,
          error: { code: "BUSY", message: m.community_pages_bridge_pending_confirm() },
        },
        ALLOWED_ORIGIN,
      )
      await act(async () => { await result.current.confirmSend("send_ok") })

      act(() => {
        window.dispatchEvent(new MessageEvent("message", {
          origin: ALLOWED_ORIGIN,
          source: contentWindow,
          data: { channel: "alook-page-v1", id: "send_fail", method: "send", params: { text: "Fail" } },
        }))
      })
      await act(async () => { await result.current.confirmSend("send_fail") })
      expect(postMessage).toHaveBeenCalledWith(
        {
          channel: "alook-page-v1",
          id: "send_fail",
          ok: false,
          error: { code: "SEND_FAILED", message: m.community_pages_bridge_send_error() },
        },
        ALLOWED_ORIGIN,
      )
      expect(apiSpy).toHaveBeenCalledTimes(4)
    } finally {
      setLocale("en", { reload: false })
    }
  })

  it("parses valid opaque surface colors with WCAG 0.198 threshold and rejects ReDoS, injection, or translucent values", () => {
    expect(parsePageSurfaceColor("#fff")).toEqual({ background: "rgb(255, 255, 255)", isDark: false })
    expect(parsePageSurfaceColor("#ffffff")).toEqual({ background: "rgb(255, 255, 255)", isDark: false })
    expect(parsePageSurfaceColor("#f6f2e9")).toEqual({ background: "rgb(246, 242, 233)", isDark: false })
    expect(parsePageSurfaceColor("#d4a373")).toEqual({ background: "rgb(212, 163, 115)", isDark: false })
    expect(parsePageSurfaceColor("#b0b0b0")).toEqual({ background: "rgb(176, 176, 176)", isDark: false })
    expect(parsePageSurfaceColor("#f59e0b")).toEqual({ background: "rgb(245, 158, 11)", isDark: false })
    expect(parsePageSurfaceColor("#38bdf8")).toEqual({ background: "rgb(56, 189, 248)", isDark: false })
    expect(parsePageSurfaceColor("#0f172a")).toEqual({ background: "rgb(15, 23, 42)", isDark: true })
    expect(parsePageSurfaceColor("#1e3a8a")).toEqual({ background: "rgb(30, 58, 138)", isDark: true })
    expect(parsePageSurfaceColor("#374151")).toEqual({ background: "rgb(55, 65, 81)", isDark: true })
    expect(parsePageSurfaceColor("rgb(15, 23, 42)")).toEqual({ background: "rgb(15, 23, 42)", isDark: true })
    expect(parsePageSurfaceColor("rgba(255, 255, 255, 0.95)")).toEqual({
      background: "rgb(255, 255, 255)",
      isDark: false,
    })
    expect(parsePageSurfaceColor("rgba(15, 23, 42, .95)")).toEqual({
      background: "rgb(15, 23, 42)",
      isDark: true,
    })
    expect(parsePageSurfaceColor("rgb(246 242 233 / 95%)")).toEqual({
      background: "rgb(246, 242, 233)",
      isDark: false,
    })

    for (const bad of [
      null,
      undefined,
      123,
      "",
      "transparent",
      "rgba(0, 0, 0, 0)",
      "rgba(0, 0, 0, 0.89)",
      "rgba(15, 23, 42, )",
      "rgba(15, 23, 42, %)",
      "rgb(15 23 42 / )",
      "rgb(15, 23 42)",
      "rgb(255 255 255 / 50%)",
      "rgb(256, 0, 0)",
      "url(javascript:alert(1))",
      "#fff; background: red",
      "expression(alert(1))",
    ]) {
      expect(parsePageSurfaceColor(bad)).toBeNull()
    }

    const redosPayloads = [
      `rgb(1${" ".repeat(120_000)}2 3)`,
      `rgba(255,${" ".repeat(120_000)}255, 255, 1)`,
      `rgb(${"1 ".repeat(60_000)})`,
    ]
    const start = performance.now()
    for (const payload of redosPayloads) {
      expect(parsePageSurfaceColor(payload)).toBeNull()
    }
    expect(performance.now() - start).toBeLessThan(20)
  })

  it("forwards trusted frame.ready and frame.theme surface colors and rejects untrusted origins or sources", () => {
    const { iframeRef, contentWindow } = makeIframeRef()
    const onFrameReady = vi.fn()
    const onSurfaceColor = vi.fn()
    renderHook(() =>
      usePageInteractiveBridge({
        iframeRef,
        allowedOrigin: ALLOWED_ORIGIN,
        pageId: "pg_surface",
        canWrite: false,
        canSend: false,
        botName: null,
        enabled: true,
        onFrameReady,
        onSurfaceColor,
      }),
    )

    // Untrusted origin and wrong source are ignored
    window.dispatchEvent(new MessageEvent("message", {
      origin: "https://evil.example",
      source: contentWindow,
      data: { channel: "alook-page-v1", event: "frame.ready", backgroundColor: "#ffffff" },
    }))
    window.dispatchEvent(new MessageEvent("message", {
      origin: ALLOWED_ORIGIN,
      source: window,
      data: { channel: "alook-page-v1", event: "frame.theme", backgroundColor: "#0f172a" },
    }))
    expect(onFrameReady).not.toHaveBeenCalled()
    expect(onSurfaceColor).not.toHaveBeenCalled()

    // frame.ready without backgroundColor does not touch surface color
    window.dispatchEvent(new MessageEvent("message", {
      origin: ALLOWED_ORIGIN,
      source: contentWindow,
      data: { channel: "alook-page-v1", event: "frame.ready" },
    }))
    expect(onFrameReady).toHaveBeenCalledTimes(1)
    expect(onSurfaceColor).not.toHaveBeenCalled()

    // Trusted frame.ready with backgroundColor parses and reports surface color
    window.dispatchEvent(new MessageEvent("message", {
      origin: ALLOWED_ORIGIN,
      source: contentWindow,
      data: { channel: "alook-page-v1", event: "frame.ready", backgroundColor: "#ffffff" },
    }))
    expect(onSurfaceColor).toHaveBeenLastCalledWith({ background: "rgb(255, 255, 255)", isDark: false })

    // Trusted frame.theme updates color and clears on invalid/transparent payload
    window.dispatchEvent(new MessageEvent("message", {
      origin: ALLOWED_ORIGIN,
      source: contentWindow,
      data: { channel: "alook-page-v1", event: "frame.theme", backgroundColor: "#0f172a" },
    }))
    expect(onSurfaceColor).toHaveBeenLastCalledWith({ background: "rgb(15, 23, 42)", isDark: true })

    window.dispatchEvent(new MessageEvent("message", {
      origin: ALLOWED_ORIGIN,
      source: contentWindow,
      data: { channel: "alook-page-v1", event: "frame.theme", backgroundColor: "rgba(0, 0, 0, 0)" },
    }))
    expect(onSurfaceColor).toHaveBeenLastCalledWith(null)
  })
})
