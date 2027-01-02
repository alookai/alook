"use client"

import * as m from "#paraglide/messages"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { webSdk } from "@/lib/alook-sdk"
import {
  fetchPageViewerToken,
  formatPagesError,
  type PageViewerIdentity,
  type PageViewerTokenResponse,
} from "@/lib/community/media/open-artifact"
import { isAbortError } from "@/lib/errors"

const CH = "alook-page-v1"
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
export interface PendingPageSend { reqId: string; text: string; pageId: string }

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
  viewer?: PageViewerIdentity | null
  onFrameReady?: () => void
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
    viewer,
    onFrameReady,
  } = opts
  const [pendingState, setPendingState] = useState<PendingPageSend | null>(null)
  const [sending, setSending] = useState(false)
  const pendingRef = useRef<PendingPageSend | null>(null)
  const sendingRef = useRef(false)
  const initMetaRef = useRef({ isLive, liveTicket, viewer })
  const onFrameReadyRef = useRef(onFrameReady)
  const inFlightTicketRef = useRef<Promise<PageViewerTokenResponse> | null>(null)
  useEffect(() => {
    initMetaRef.current = { isLive, liveTicket, viewer }
  }, [isLive, liveTicket, viewer])
  useEffect(() => {
    onFrameReadyRef.current = onFrameReady
  }, [onFrameReady])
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
      return
    }
    const ticketController = new AbortController()
    const ok = (id: string, result: unknown) => {
      if (!ticketController.signal.aborted) post({ id, ok: true, result })
    }
    const err = (id: string, code: string, message: string, extra?: Record<string, unknown>) => {
      if (!ticketController.signal.aborted) post({ id, ok: false, error: { code, message, ...extra } })
    }

    const onMessage = (event: MessageEvent) => {
      const win = iframeRef.current?.contentWindow
      if (!win || event.source !== win || event.origin !== allowedOrigin) return
      const msg = event.data
      if (!isRec(msg) || msg.channel !== CH) return
      if (msg.event === "frame.ready") {
        onFrameReadyRef.current?.()
        return
      }
      if (typeof msg.id !== "string") return
      const id = msg.id
      const params = isRec(msg.params) ? msg.params : {}

      if (msg.method === "init") {
        onFrameReadyRef.current?.()
        const meta = initMetaRef.current
        return ok(id, {
          mode: canWrite ? "collaborate" : "view",
          pageId,
          canWrite,
          canSend,
          botName,
          ...(meta.isLive !== undefined ? { isLive: meta.isLive } : {}),
          ...(meta.liveTicket ? { liveTicket: meta.liveTicket } : {}),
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
            if (!res.liveTicket) return err(id, "UNAVAILABLE", m.community_pages_bridge_session_unavailable())
            ok(id, {
              liveTicket: res.liveTicket,
              expiresAt: res.expiresAt,
              ...(res.isLive !== undefined ? { isLive: res.isLive } : {}),
              ...(res.viewer ? { viewer: res.viewer } : {}),
            })
          },
          (e: unknown) => {
            if (ticketController.signal.aborted || isAbortError(e)) return
            err(id, "TICKET_FAILED", formatPagesError(e, m.community_pages_bridge_ticket_refresh_error()))
          },
        )
        return
      }
      if (msg.method === "send") {
        if (!canSend) return err(id, "FORBIDDEN", m.community_pages_bridge_send_unavailable())
        const text = typeof params.text === "string" ? params.text.trim() : ""
        if (!text || text.length > 500) return err(id, "INVALID_ARGUMENT", m.community_pages_bridge_message_length())
        if (pendingRef.current) return err(id, "BUSY", m.community_pages_bridge_pending_confirm())
        setPending({ reqId: id, text, pageId })
        return
      }
      err(id, "UNKNOWN_METHOD", m.community_pages_bridge_unsupported_action())
    }

    window.addEventListener("message", onMessage)
    return () => {
      ticketController.abort()
      inFlightTicketRef.current = null
      window.removeEventListener("message", onMessage)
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
      toast(
        botName
          ? m.community_messages_artifact_share_sent_to({ target: botName })
          : m.community_pages_bridge_update_sent(),
      )
    } catch (e) {
      const message = formatPagesError(e, m.community_pages_bridge_send_error())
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
