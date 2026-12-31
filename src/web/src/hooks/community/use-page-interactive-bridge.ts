"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { webSdk } from "@/lib/alook-sdk"
import {
  fetchPageViewerToken,
  subscribePageStateUpdated,
  type PageViewerIdentity,
  type PageViewerTokenResponse,
} from "@/lib/community/media/open-artifact"
import { ApiError, isAbortError } from "@/lib/errors"

const CH = "alook-page-v1"
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
type Snap = { state: Record<string, unknown>; version: number; updatedAt: string | null }
export interface PendingPageSend { reqId: string; text: string; pageId: string }

const snap = (s: Snap): Snap => ({ state: s.state, version: s.version, updatedAt: s.updatedAt })

export function usePageInteractiveBridge(opts: {
  iframeRef: React.RefObject<HTMLIFrameElement | null>
  allowedOrigin: string | null
  pageId: string | null
  sourceMessageId?: string
  canWrite: boolean
  canSend: boolean
  botName: string | null
  enabled: boolean
  isLive?: boolean
  liveTicket?: string | null
  defaultRoomCode?: string | null
  viewer?: PageViewerIdentity | null
  onRoomInvite?: () => void
}) {
  const {
    iframeRef,
    allowedOrigin,
    pageId,
    sourceMessageId,
    canWrite,
    canSend,
    botName,
    enabled,
    isLive,
    liveTicket,
    defaultRoomCode,
    viewer,
    onRoomInvite,
  } = opts
  const [pendingState, setPendingState] = useState<PendingPageSend | null>(null)
  const [sending, setSending] = useState(false)
  const lastVerRef = useRef(-1)
  const pendingRef = useRef<PendingPageSend | null>(null)
  const sendingRef = useRef(false)
  const onRoomInviteRef = useRef(onRoomInvite)
  const initMetaRef = useRef({ isLive, liveTicket, defaultRoomCode, viewer })
  const inFlightTicketRef = useRef<Promise<PageViewerTokenResponse> | null>(null)
  useEffect(() => {
    onRoomInviteRef.current = onRoomInvite
  }, [onRoomInvite])
  useEffect(() => {
    initMetaRef.current = { isLive, liveTicket, defaultRoomCode, viewer }
  }, [defaultRoomCode, isLive, liveTicket, viewer])
  const pendingSend = enabled && pageId && allowedOrigin && pendingState?.pageId === pageId ? pendingState : null

  const setPending = useCallback((next: PendingPageSend | null) => {
    pendingRef.current = next
    setPendingState(next)
  }, [])

  const post = useCallback((payload: Record<string, unknown>) => {
    const win = iframeRef.current?.contentWindow
    if (win && allowedOrigin) win.postMessage({ channel: CH, ...payload }, allowedOrigin)
  }, [allowedOrigin, iframeRef])

  useEffect(() => {
    const cancelStale = () => {
      if (!pendingRef.current) return
      post({ id: pendingRef.current.reqId, ok: true, result: { sent: false, cancelled: true } })
      setPending(null)
    }
    if (!enabled || !pageId || !allowedOrigin) {
      cancelStale()
      lastVerRef.current = -1
      return
    }
    const ticketController = new AbortController()
    const ok = (id: string, result: unknown) => {
      if (!ticketController.signal.aborted) post({ id, ok: true, result })
    }
    const err = (id: string, code: string, message: string, extra?: Record<string, unknown>) => {
      if (!ticketController.signal.aborted) post({ id, ok: false, error: { code, message, ...extra } })
    }
    const getState = () => webSdk.pages.getState<Snap>(pageId, sourceMessageId)
    const accept = (id: string, s: Snap) => {
      lastVerRef.current = Math.max(lastVerRef.current, s.version)
      ok(id, snap(s))
    }
    const resyncState = () => {
      if (lastVerRef.current < 0) return
      void getState().then((s) => {
        if (s.version <= lastVerRef.current) return
        lastVerRef.current = s.version
        post({ event: "state.changed", data: snap(s) })
      }).catch(() => {})
    }

    const onMessage = (event: MessageEvent) => {
      const win = iframeRef.current?.contentWindow
      if (!win || event.source !== win || event.origin !== allowedOrigin) return
      const msg = event.data
      if (!isRec(msg) || msg.channel !== CH || typeof msg.id !== "string") return
      const id = msg.id
      const params = isRec(msg.params) ? msg.params : {}

      if (msg.method === "init") {
        const meta = initMetaRef.current
        return ok(id, {
          mode: canWrite ? "collaborate" : "view",
          pageId,
          canWrite,
          canSend,
          botName,
          ...(meta.isLive !== undefined ? { isLive: meta.isLive } : {}),
          ...(meta.liveTicket ? { liveTicket: meta.liveTicket } : {}),
          ...(meta.defaultRoomCode ? { defaultRoomCode: meta.defaultRoomCode } : {}),
          ...(meta.viewer ? { viewer: meta.viewer } : {}),
        })
      }
      if (msg.method === "live.ticket") {
        const req =
          inFlightTicketRef.current ??
          fetchPageViewerToken(pageId, {
            signal: ticketController.signal,
            sourceMessageId,
          }).finally(() => {
            if (inFlightTicketRef.current === req) {
              inFlightTicketRef.current = null
            }
          })
        inFlightTicketRef.current = req
        void req.then(
          (res) => {
            if (ticketController.signal.aborted) return
            if (!res.liveTicket) return err(id, "UNAVAILABLE", "Live session unavailable")
            ok(id, {
              liveTicket: res.liveTicket,
              expiresAt: res.expiresAt,
              ...(res.isLive !== undefined ? { isLive: res.isLive } : {}),
              ...(res.defaultRoomCode ? { defaultRoomCode: res.defaultRoomCode } : {}),
              ...(res.viewer ? { viewer: res.viewer } : {}),
            })
          },
          (e: unknown) => {
            if (ticketController.signal.aborted || isAbortError(e)) return
            err(id, "TICKET_FAILED", e instanceof Error ? e.message : "Could not refresh live ticket")
          },
        )
        return
      }
      if (msg.method === "room.invite") {
        if (!onRoomInviteRef.current) return err(id, "UNAVAILABLE", "Share dialog unavailable")
        onRoomInviteRef.current()
        return ok(id, { opened: true })
      }
      if (msg.method === "state.get") {
        void getState().then((s) => accept(id, s), () => err(id, "LOAD_FAILED", "Could not load page data"))
        return
      }
      if (msg.method === "state.set") {
        if (!canWrite) return err(id, "FORBIDDEN", "This page is view only")
        const baseVersion = typeof params.baseVersion === "number" ? params.baseVersion : -1
        if (!Number.isInteger(baseVersion) || baseVersion < 0) return err(id, "INVALID_ARGUMENT", "Invalid update version")
        const body = params.replace === true
          ? { baseVersion, replace: true, ...(isRec(params.state) ? { state: params.state } : {}) }
          : { baseVersion, ...(isRec(params.patch) ? { patch: params.patch } : {}) }
        void webSdk.pages.updateState<Snap>(pageId, body, sourceMessageId).then(
          (s) => accept(id, s),
          async (e: unknown) => {
            if (e instanceof ApiError && e.status === 409) {
              const latest = await getState().catch(() => null)
              if (latest) lastVerRef.current = Math.max(lastVerRef.current, latest.version)
              return err(id, "CONFLICT", e.message, latest ? { current: snap(latest) } : undefined)
            }
            err(id, "SAVE_FAILED", e instanceof Error ? e.message : "Could not save changes")
          },
        )
        return
      }
      if (msg.method === "send") {
        if (!canSend) return err(id, "FORBIDDEN", "Sending messages isn't available on this page")
        const text = typeof params.text === "string" ? params.text.trim() : ""
        if (!text || text.length > 500) return err(id, "INVALID_ARGUMENT", "Message text must be 1 to 500 characters")
        if (pendingRef.current) return err(id, "BUSY", "A message is already waiting for confirmation")
        setPending({ reqId: id, text, pageId })
        return
      }
      err(id, "UNKNOWN_METHOD", "Unsupported action")
    }

    const onVisibility = () => {
      if (document.visibilityState === "visible") resyncState()
    }
    const unsub = subscribePageStateUpdated((ev) => {
      if (ev === null || (ev.pageId === pageId && ev.version > lastVerRef.current)) resyncState()
    })
    window.addEventListener("message", onMessage)
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      ticketController.abort()
      inFlightTicketRef.current = null
      unsub()
      window.removeEventListener("message", onMessage)
      document.removeEventListener("visibilitychange", onVisibility)
      cancelStale()
    }
  }, [
    allowedOrigin,
    botName,
    canSend,
    canWrite,
    enabled,
    iframeRef,
    pageId,
    post,
    setPending,
    sourceMessageId,
  ])

  const cancelSend = useCallback(() => {
    const cur = pendingRef.current
    setPending(null)
    if (cur) post({ id: cur.reqId, ok: true, result: { sent: false, cancelled: true } })
  }, [post, setPending])

  const confirmSend = useCallback(async (reqId: string) => {
    const cur = pendingRef.current
    if (!cur || cur.reqId !== reqId || !pageId || sendingRef.current) return
    sendingRef.current = true
    setSending(true)
    try {
      await webSdk.pages.send(pageId, cur.text, sourceMessageId)
      setPending(null)
      post({ id: cur.reqId, ok: true, result: { sent: true, cancelled: false } })
      toast(botName ? `Sent to ${botName}` : "Update sent")
    } catch (e) {
      const message = e instanceof Error ? e.message : "Could not send message"
      setPending(null)
      post({ id: cur.reqId, ok: false, error: { code: "SEND_FAILED", message } })
      toast.error(message)
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }, [botName, pageId, post, setPending, sourceMessageId])

  return { pendingSend, sending, confirmSend, cancelSend }
}
