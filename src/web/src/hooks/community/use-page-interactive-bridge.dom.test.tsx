import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import * as apiClient from "@/lib/api/client"
import { emitPageStateUpdated } from "@/lib/community/media/open-artifact"
import { ApiError } from "@/lib/errors"
import { usePageInteractiveBridge } from "./use-page-interactive-bridge"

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

  it("enforces strict event.origin/event.source and server-authoritative canWrite", async () => {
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
      data: { channel: "alook-page-v1", id: "r1", method: "state.get" },
    }))
    window.dispatchEvent(new MessageEvent("message", {
      origin: ALLOWED_ORIGIN,
      source: window,
      data: { channel: "alook-page-v1", id: "r2", method: "state.get" },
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

    // View-only viewer cannot write state
    window.dispatchEvent(new MessageEvent("message", {
      origin: ALLOWED_ORIGIN,
      source: contentWindow,
      data: { channel: "alook-page-v1", id: "r4", method: "state.set", params: { baseVersion: 0, patch: { x: 1 } } },
    }))
    expect(postMessage).toHaveBeenCalledWith(
      { channel: "alook-page-v1", id: "r4", ok: false, error: { code: "FORBIDDEN", message: "This page is view only" } },
      ALLOWED_ORIGIN,
    )
    expect(apiSpy).not.toHaveBeenCalled()
  })

  it("handles state.get, state.set (409 conflict refetch), WS dedup, WS reconnect resync, and visibilitychange refetch", async () => {
    const { iframeRef, contentWindow, postMessage } = makeIframeRef()
    const apiSpy = vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce({ pageId: "pg_1", state: { count: 1 }, version: 2, updatedAt: "2026-12-23T00:00:00Z" })
      .mockRejectedValueOnce(new ApiError("Conflict", 409))
      .mockResolvedValueOnce({ pageId: "pg_1", state: { count: 3 }, version: 3, updatedAt: "2026-12-23T00:01:00Z" })
      .mockResolvedValueOnce({ pageId: "pg_1", state: { count: 4 }, version: 4, updatedAt: "2026-12-23T00:02:00Z" })
      .mockResolvedValueOnce({ pageId: "pg_1", state: { count: 5 }, version: 5, updatedAt: "2026-12-23T00:03:00Z" })
      .mockResolvedValueOnce({ pageId: "pg_1", state: { count: 6 }, version: 6, updatedAt: "2026-12-23T00:04:00Z" })

    renderHook(() =>
      usePageInteractiveBridge({
        iframeRef,
        allowedOrigin: ALLOWED_ORIGIN,
        pageId: "pg_1",
        canWrite: true,
        canSend: true,
        botName: "Cecilia",
        enabled: true,
      }),
    )

    window.dispatchEvent(new MessageEvent("message", {
      origin: ALLOWED_ORIGIN,
      source: contentWindow,
      data: { channel: "alook-page-v1", id: "g1", method: "state.get" },
    }))
    await waitFor(() => expect(postMessage).toHaveBeenCalledWith(
      { channel: "alook-page-v1", id: "g1", ok: true, result: { state: { count: 1 }, version: 2, updatedAt: "2026-12-23T00:00:00Z" } },
      ALLOWED_ORIGIN,
    ))

    act(() => {
      emitPageStateUpdated({
        type: "community:page.state_updated",
        pageId: "pg_1",
        version: 2,
        updatedAt: "2026-12-23T00:00:00Z",
      })
    })
    expect(apiSpy).toHaveBeenCalledTimes(1)

    window.dispatchEvent(new MessageEvent("message", {
      origin: ALLOWED_ORIGIN,
      source: contentWindow,
      data: { channel: "alook-page-v1", id: "s1", method: "state.set", params: { baseVersion: 2, patch: { count: 2 } } },
    }))
    await waitFor(() => expect(postMessage).toHaveBeenCalledWith(
      {
        channel: "alook-page-v1",
        id: "s1",
        ok: false,
        error: { code: "CONFLICT", message: "Conflict", current: { state: { count: 3 }, version: 3, updatedAt: "2026-12-23T00:01:00Z" } },
      },
      ALLOWED_ORIGIN,
    ))

    act(() => {
      emitPageStateUpdated({
        type: "community:page.state_updated",
        pageId: "pg_1",
        version: 4,
        updatedAt: "2026-12-23T00:02:00Z",
      })
    })
    await waitFor(() => expect(postMessage).toHaveBeenCalledWith(
      { channel: "alook-page-v1", event: "state.changed", data: { state: { count: 4 }, version: 4, updatedAt: "2026-12-23T00:02:00Z" } },
      ALLOWED_ORIGIN,
    ))

    // WS reconnect resync (null event) refetches state
    act(() => { emitPageStateUpdated(null) })
    await waitFor(() => expect(postMessage).toHaveBeenCalledWith(
      { channel: "alook-page-v1", event: "state.changed", data: { state: { count: 5 }, version: 5, updatedAt: "2026-12-23T00:03:00Z" } },
      ALLOWED_ORIGIN,
    ))

    // Tab visibilitychange to visible refetches state
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
    act(() => { document.dispatchEvent(new Event("visibilitychange")) })
    await waitFor(() => expect(postMessage).toHaveBeenCalledWith(
      { channel: "alook-page-v1", event: "state.changed", data: { state: { count: 6 }, version: 6, updatedAt: "2026-12-23T00:04:00Z" } },
      ALLOWED_ORIGIN,
    ))
    expect(apiSpy).toHaveBeenCalledTimes(6)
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
        { channel: "alook-page-v1", id: "tk3", ok: false, error: { code: "TICKET_FAILED", message: "Network down" } },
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

  it("localizes bridge error fallbacks, unknown method, invalid version, and default send summary", async () => {
    const { iframeRef, contentWindow, postMessage } = makeIframeRef()
    const apiSpy = vi.spyOn(apiClient, "apiFetch")
      .mockRejectedValueOnce("load_string_error")
      .mockRejectedValueOnce("save_string_error")
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce("send_string_error")

    try {
      setLocale("zh-CN", { reload: false })
      const { result } = renderHook(() =>
        usePageInteractiveBridge({
          iframeRef,
          allowedOrigin: ALLOWED_ORIGIN,
          pageId: "pg_err",
          sourceMessageId: "msg_1",
          canWrite: true,
          canSend: true,
          botName: null,
          enabled: true,
        }),
      )

      window.dispatchEvent(new MessageEvent("message", {
        origin: ALLOWED_ORIGIN,
        source: contentWindow,
        data: { channel: "alook-page-v1", id: "g1", method: "state.get" },
      }))
      await waitFor(() => expect(postMessage).toHaveBeenCalledWith(
        {
          channel: "alook-page-v1",
          id: "g1",
          ok: false,
          error: { code: "LOAD_FAILED", message: m.community_pages_bridge_load_data_error() },
        },
        ALLOWED_ORIGIN,
      ))

      window.dispatchEvent(new MessageEvent("message", {
        origin: ALLOWED_ORIGIN,
        source: contentWindow,
        data: { channel: "alook-page-v1", id: "s_bad", method: "state.set", params: { patch: {}, baseVersion: -1 } },
      }))
      expect(postMessage).toHaveBeenCalledWith(
        {
          channel: "alook-page-v1",
          id: "s_bad",
          ok: false,
          error: { code: "INVALID_ARGUMENT", message: m.community_pages_bridge_invalid_version() },
        },
        ALLOWED_ORIGIN,
      )

      window.dispatchEvent(new MessageEvent("message", {
        origin: ALLOWED_ORIGIN,
        source: contentWindow,
        data: {
          channel: "alook-page-v1",
          id: "s_err",
          method: "state.set",
          params: { patch: { a: 1 }, baseVersion: 0 },
        },
      }))
      await waitFor(() => expect(postMessage).toHaveBeenCalledWith(
        {
          channel: "alook-page-v1",
          id: "s_err",
          ok: false,
          error: { code: "SAVE_FAILED", message: m.community_pages_bridge_save_error() },
        },
        ALLOWED_ORIGIN,
      ))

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
      })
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
})
