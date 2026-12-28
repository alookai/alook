"use client"

import { useId, useMemo, useState } from "react"
import { Check, LoaderCircle, OctagonAlert } from "lucide-react"
import { toast } from "sonner"
import { validateGenUiSource } from "@alook/shared/genui-parser"
import { MAX_GENUI_BYTES } from "@alook/shared/genui-preview"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import { copyTextWithFeedback } from "@/lib/clipboard"
import { registerAccountCacheResetHook } from "@/lib/community/account-cache-lifecycle"
import { evaluateGenUiProgram, type GenUiHostCapabilities } from "@/lib/community/genui/evaluator"
import { useGenUiSurfaceState } from "@/lib/community/genui/state"
import type { DecisionCardSubmitHandler } from "../decision-card"
import { renderGenUiNode } from "./genui-catalog"

const MAX_REPLY_CHARS = 1_000
const MAX_PARSED_GENUI_PROGRAMS = 64
const SENT_REPLY_PREFIX = "alook:genui-reply:"
const inFlightReplies = new Set<string>()
const pendingNonces = new Map<string, { text: string; nonce: string }>()
const parsedProgramCache = new Map<string, ReturnType<typeof validateGenUiSource>>()
const parsedProgramEncoder = new TextEncoder()

function getCachedValidatedGenUiSource(source: string): ReturnType<typeof validateGenUiSource> {
  const cached = parsedProgramCache.get(source)
  if (cached !== undefined) {
    parsedProgramCache.delete(source)
    parsedProgramCache.set(source, cached)
    return cached
  }
  const result = validateGenUiSource(source)
  if (source.length <= MAX_GENUI_BYTES && parsedProgramEncoder.encode(source).byteLength <= MAX_GENUI_BYTES) {
    parsedProgramCache.set(source, result)
    if (parsedProgramCache.size > MAX_PARSED_GENUI_PROGRAMS) {
      const oldest = parsedProgramCache.keys().next().value
      if (oldest !== undefined) parsedProgramCache.delete(oldest)
    }
  }
  return result
}

export function clearParsedGenUiProgramCache(): void {
  parsedProgramCache.clear()
}

registerAccountCacheResetHook(clearParsedGenUiProgramCache)
registerAccountStorageResetListener(clearParsedGenUiProgramCache)

function generateReplyNonce(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `genui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function sanitizeGenUiReplyText(rawText: string): string {
  return rawText
    .split("\n")
    .map((line) => {
      let lastIdx = -1
      for (const m of line.matchAll(/#\d{4}/g)) lastIdx = m.index ?? -1
      return lastIdx > 0
        ? line.slice(0, lastIdx).replace(/@/g, "") + line.slice(lastIdx)
        : line
    })
    .join("\n")
    .replace(/@+(everyone|here)\b/gi, "$1")
    .trim()
}

function readPersistedReply(replyKey: string): string | null {
  if (!replyKey || typeof window === "undefined") return null
  try {
    return window.localStorage.getItem(`${SENT_REPLY_PREFIX}${replyKey}`)
  } catch {
    return null
  }
}

function writePersistedReply(replyKey: string, text: string): void {
  if (!replyKey || typeof window === "undefined") return
  try {
    window.localStorage.setItem(`${SENT_REPLY_PREFIX}${replyKey}`, text)
  } catch {
    // Ignore storage quota/private-mode errors.
  }
}

export function GenUiErrorCard({ title, detail, hint }: { title: string; detail: string; hint?: string }) {
  return (
    <div role="alert" data-genui-error="" data-base-ui-swipe-ignore="x" className="flex min-w-0 items-start gap-2.5 rounded-xl border border-destructive/35 bg-destructive/10 px-3.5 py-3 text-sm text-foreground">
      <OctagonAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="font-semibold text-foreground">{title}</div>
        <div className="wrap-break-word text-xs text-muted-foreground">{detail}</div>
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
  onSubmitReply,
}: {
  surfaceKey: string
  source: string
  messageId?: string
  viewerUserId?: string
  onSubmitReply?: DecisionCardSubmitHandler
}) {
  const replyKey = messageId ? `${viewerUserId ?? "anon"}:${surfaceKey}` : ""
  const svgPrefix = useId().replace(/[^a-zA-Z0-9_-]/g, "")
  const [replyState, setReplyState] = useState<{ status: "idle" | "sending" | "sent" | "error"; text?: string }>(() => {
    const persisted = readPersistedReply(replyKey)
    return persisted ? { status: "sent", text: persisted } : { status: "idle" }
  })
  const [eventError, setEventError] = useState<string | null>(null)
  const { surfaceState, revision } = useGenUiSurfaceState(surfaceKey)
  const validated = useMemo(() => getCachedValidatedGenUiSource(source), [source])

  const capabilities = useMemo<GenUiHostCapabilities>(() => ({
    sendReply: (rawText: string) => {
      const sanitized = sanitizeGenUiReplyText(rawText)
      if (!sanitized) { toast.error("Reply text cannot be empty"); return }
      if (sanitized.length > MAX_REPLY_CHARS) { toast.error(`Reply exceeds ${MAX_REPLY_CHARS.toLocaleString()} characters`); return }
      if (!onSubmitReply || !messageId) { toast.info("Read-only preview — reply disabled"); return }
      if (inFlightReplies.has(replyKey)) return
      if (readPersistedReply(replyKey)) { toast.info("Already replied to this card"); return }
      const existing = pendingNonces.get(replyKey)
      const nonce = existing?.text === sanitized ? existing.nonce : generateReplyNonce()
      pendingNonces.set(replyKey, { text: sanitized, nonce })
      inFlightReplies.add(replyKey)
      setReplyState({ status: "sending", text: sanitized })
      void onSubmitReply(messageId, sanitized, nonce)
        .then((receipt) => {
          pendingNonces.delete(replyKey)
          if (receipt.replyToId !== messageId && !receipt.queued) {
            const msg = "Could not link your reply to this card — reload and try again."
            setReplyState({ status: "error", text: msg })
            toast.error(msg)
            return
          }
          writePersistedReply(replyKey, sanitized)
          setReplyState({ status: "sent", text: sanitized })
          toast.success("Reply sent")
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : "Could not send reply"
          setReplyState({ status: "error", text: msg })
          toast.error(msg)
        })
        .finally(() => { inFlightReplies.delete(replyKey) })
    },
    copy: (text: string) => {
      void copyTextWithFeedback(text, {
        onSuccess: () => toast.success("Copied"),
        onError: () => toast.error("Could not copy to clipboard"),
      })
    },
    toast: (message: string, tone = "info") => {
      if (tone === "success") toast.success(message)
      else if (tone === "warning") toast.warning(message)
      else if (tone === "error") toast.error(message)
      else toast.info(message)
    },
  }), [messageId, onSubmitReply, replyKey])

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
      return { ok: false as const, message: error instanceof Error ? error.message : String(error) }
    }
  }, [validated, surfaceState, revision, capabilities])

  if (!validated.ok) {
    return (
      <GenUiErrorCard
        title="Couldn’t show this card"
        detail="This card couldn’t load properly. Ask the sender to try again."
      />
    )
  }
  if (!evaluation || !evaluation.ok) {
    return (
      <GenUiErrorCard
        title="Couldn’t show this card"
        detail="Something went wrong while loading this card. Ask the sender to try again."
      />
    )
  }

  return (
    <div data-genui-surface="" data-base-ui-swipe-ignore="x" className="flex min-w-0 max-w-full flex-col gap-2">
      {renderGenUiNode(evaluation.tree, svgPrefix)}
      {replyState.status !== "idle" && (
        <div role="status" data-genui-reply-status={replyState.status} className="flex min-w-0 items-center gap-2 rounded-lg border border-border/70 bg-muted/50 px-3 py-1.5 text-xs text-muted-foreground">
          {replyState.status === "sending" && <LoaderCircle className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />}
          {replyState.status === "sent" && <Check className="size-3.5 shrink-0 text-(--approval-pass)" aria-hidden="true" />}
          {replyState.status === "error" && <OctagonAlert className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />}
          <span className="min-w-0 truncate">
            {replyState.status === "sending" ? "Sending reply…" : replyState.status === "sent" ? `Replied: ${replyState.text}` : replyState.text || "Could not send reply"}
          </span>
        </div>
      )}
      {eventError && (
        <GenUiErrorCard
          title="That didn’t work"
          detail="Something went wrong with that action. Try again."
        />
      )}
    </div>
  )
}
