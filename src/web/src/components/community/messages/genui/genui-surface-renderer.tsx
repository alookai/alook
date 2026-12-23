"use client"

import { useMemo, useState } from "react"
import { Check, LoaderCircle, OctagonAlert } from "lucide-react"
import { toast } from "sonner"
import { validateGenUiSource } from "@alook/shared/genui-parser"
import { useGenUiSurfaceState } from "@/hooks/community/use-genui-surface-state"
import { evaluateGenUiProgram, type GenUiHostCapabilities } from "@/lib/community/genui/evaluator"
import type { DecisionCardSubmitHandler } from "../decision-card"
import { renderGenUiNode } from "./genui-catalog"

const MAX_REPLY_CHARS = 1_000
const SENT_REPLY_PREFIX = "alook:genui-reply:"
const inFlightReplies = new Set<string>()

function generateReplyNonce(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID()
  return `genui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function readPersistedReply(viewerUserId: string | undefined, messageId: string | undefined): string | null {
  if (!messageId || typeof window === "undefined") return null
  try {
    return window.localStorage.getItem(`${SENT_REPLY_PREFIX}${viewerUserId ?? "anon"}:${messageId}`)
  } catch {
    return null
  }
}

function writePersistedReply(viewerUserId: string | undefined, messageId: string | undefined, text: string): void {
  if (!messageId || typeof window === "undefined") return
  try {
    window.localStorage.setItem(`${SENT_REPLY_PREFIX}${viewerUserId ?? "anon"}:${messageId}`, text)
  } catch {
    // Best-effort persistence (ignore storage quota/private-mode errors).
  }
}

export function GenUiErrorCard({ title, detail, hint }: { title: string; detail: string; hint?: string }) {
  return (
    <div
      role="alert"
      data-genui-error=""
      className="flex min-w-0 items-start gap-2.5 rounded-xl border border-destructive/35 bg-destructive/10 px-3.5 py-3 text-sm text-foreground"
    >
      <OctagonAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="font-semibold text-foreground">{title}</div>
        <div className="wrap-break-word font-mono text-xs text-muted-foreground">{detail}</div>
        {hint && <div className="text-xs text-muted-foreground">{hint}</div>}
      </div>
    </div>
  )
}

export function GenUiSurfaceRenderer({
  surfaceKey,
  source,
  messageId,
  viewerUserId,
  readOnly,
  onSubmitReply,
}: {
  surfaceKey: string
  source: string
  messageId?: string
  viewerUserId?: string
  readOnly?: boolean
  onSubmitReply?: DecisionCardSubmitHandler
}) {
  const [replyState, setReplyState] = useState<{ status: "idle" | "sending" | "sent" | "error"; text?: string }>(() => {
    const persisted = readPersistedReply(viewerUserId, messageId)
    return persisted ? { status: "sent", text: persisted } : { status: "idle" }
  })
  const [eventError, setEventError] = useState<string | null>(null)
  const { surfaceState, revision } = useGenUiSurfaceState(surfaceKey)

  const validated = useMemo(() => validateGenUiSource(source), [source])

  const capabilities = useMemo<GenUiHostCapabilities>(() => ({
    sendReply: (rawText: string) => {
      const sanitized = rawText.replace(/@everyone\b/gi, "everyone").trim()
      if (!sanitized) {
        toast.error("Reply text cannot be empty")
        return
      }
      if (sanitized.length > MAX_REPLY_CHARS) {
        toast.error(`Reply exceeds ${MAX_REPLY_CHARS.toLocaleString()} characters`)
        return
      }
      if (readOnly || !onSubmitReply || !messageId) {
        toast.info("Read-only preview — reply disabled")
        return
      }
      const lockKey = `${viewerUserId ?? "anon"}:${messageId}`
      if (inFlightReplies.has(lockKey)) return
      if (readPersistedReply(viewerUserId, messageId)) {
        toast.info("Already replied to this card")
        return
      }
      inFlightReplies.add(lockKey)
      setReplyState({ status: "sending", text: sanitized })
      void onSubmitReply(messageId, sanitized, generateReplyNonce())
        .then(() => {
          writePersistedReply(viewerUserId, messageId, sanitized)
          setReplyState({ status: "sent", text: sanitized })
          toast.success("Reply sent")
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : "Could not send reply"
          setReplyState({ status: "error", text: msg })
          toast.error(msg)
        })
        .finally(() => {
          inFlightReplies.delete(lockKey)
        })
    },
    copy: (text: string) => {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(text).then(
          () => toast.success("Copied"),
          () => toast.error("Could not copy to clipboard"),
        )
      } else {
        toast.success("Copied")
      }
    },
    toast: (message: string, tone = "info") => {
      if (tone === "success") toast.success(message)
      else if (tone === "warning") toast.warning(message)
      else if (tone === "error") toast.error(message)
      else toast.info(message)
    },
  }), [messageId, onSubmitReply, readOnly, viewerUserId])

  const evaluation = useMemo(() => {
    void revision
    if (!validated.ok) return null
    try {
      return {
        ok: true as const,
        tree: evaluateGenUiProgram(validated.program, surfaceState, capabilities, {
          onEventError: (err) => setEventError(err.message),
        }),
      }
    } catch (error) {
      return {
        ok: false as const,
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }, [validated, surfaceState, revision, capabilities])

  if (!validated.ok) {
    return <GenUiErrorCard title="Interactive card couldn’t parse" detail={validated.error} hint={validated.hint} />
  }
  if (!evaluation || !evaluation.ok) {
    return <GenUiErrorCard title="Interactive card stopped" detail={evaluation?.message ?? "Runtime error"} />
  }

  return (
    <div data-genui-surface="" className="flex min-w-0 max-w-full flex-col gap-2">
      {renderGenUiNode(evaluation.tree)}
      {replyState.status !== "idle" && (
        <div
          role="status"
          data-genui-reply-status={replyState.status}
          className="flex min-w-0 items-center gap-2 rounded-lg border border-border/70 bg-muted/50 px-3 py-1.5 text-xs text-muted-foreground"
        >
          {replyState.status === "sending" && <LoaderCircle className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />}
          {replyState.status === "sent" && <Check className="size-3.5 shrink-0 text-(--approval-pass)" aria-hidden="true" />}
          {replyState.status === "error" && <OctagonAlert className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />}
          <span className="min-w-0 truncate">
            {replyState.status === "sending"
              ? "Sending reply…"
              : replyState.status === "sent"
                ? `Replied: ${replyState.text}`
                : replyState.text || "Could not send reply"}
          </span>
        </div>
      )}
      {eventError && <GenUiErrorCard title="Action error" detail={eventError} />}
    </div>
  )
}
