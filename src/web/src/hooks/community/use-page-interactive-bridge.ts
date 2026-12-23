"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { apiFetch } from "@/lib/api/client"
import { subscribePageStateUpdated } from "@/lib/community/media/open-artifact"
import { ApiError } from "@/lib/errors"

const CH = "alook-page-v1"
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
type Snap = { state: Record<string, unknown>; version: number; updatedAt: string | null }
export interface PendingPageSend { reqId: string; text: string; pageId: string }

const snap = (s: Snap): Snap => ({ state: s.state, version: s.version, updatedAt: s.updatedAt })
const urlFor = (pageId: string, suffix: string, src?: string) =>
  `/api/community/pages/${encodeURIComponent(pageId)}/${suffix}${src?.trim() ? `?sourceMessageId=${encodeURIComponent(src.trim())}` : ""}`

export function usePageInteractiveBridge(opts: {
  iframeRef: React.RefObject<HTMLIFrameElement | null>; allowedOrigin: string | null; pageId: string | null
  sourceMessageId?: string; canWrite: boolean; canSend: boolean; botName: string | null; enabled: boolean
}) {
  const { iframeRef, allowedOrigin, pageId, sourceMessageId, canWrite, canSend, botName, enabled } = opts
  const [pendingState, setPendingState] = useState<PendingPageSend | null>(null)
  const [sending, setSending] = useState(false)
  const lastVerRef = useRef(-1)
  const pendingRef = useRef<PendingPageSend | null>(null)
  const sendingRef = useRef(false)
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
      pendingRef.current = null
    }
    if (!enabled || !pageId || !allowedOrigin) {
      cancelStale()
      lastVerRef.current = -1
      return
    }
    const ok = (id: string, result: unknown) => post({ id, ok: true, result })
    const err = (id: string, code: string, message: string, extra?: Record<string, unknown>) =>
      post({ id, ok: false, error: { code, message, ...extra } })
    const getState = () => apiFetch<Snap>(urlFor(pageId, "state", sourceMessageId), { method: "GET" })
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

      if (msg.method === "init") return ok(id, { mode: canWrite ? "collaborate" : "view", pageId, canWrite, canSend, botName })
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
        void apiFetch<Snap>(urlFor(pageId, "state", sourceMessageId), { method: "PUT", body: JSON.stringify(body) }).then(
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
        if (!canSend) return err(id, "FORBIDDEN", "Notifications are unavailable on this page")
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
      unsub()
      window.removeEventListener("message", onMessage)
      document.removeEventListener("visibilitychange", onVisibility)
      cancelStale()
    }
  }, [allowedOrigin, botName, canSend, canWrite, enabled, iframeRef, pageId, post, setPending, sourceMessageId])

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
      await apiFetch(urlFor(pageId, "send", sourceMessageId), { method: "POST", body: JSON.stringify({ text: cur.text }) })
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
