"use client"

import * as i18n from "#paraglide/messages"
import {
  community_messages_genui_action_error_title,
} from "#paraglide/messages/community_messages_genui_action_error_title"
import {
  community_messages_genui_render_error_title,
} from "#paraglide/messages/community_messages_genui_render_error_title"
import { community_messages_genui_reply_error } from "#paraglide/messages/community_messages_genui_reply_error"
import { community_messages_genui_reply_sending } from "#paraglide/messages/community_messages_genui_reply_sending"
import { getLocale } from "#paraglide/runtime"
import { useCallback, useId, useMemo, useRef, useState, type Ref } from "react"
import { LoaderCircle, OctagonAlert } from "lucide-react"
import { toast } from "sonner"
import { validateGenUiSource } from "@alook/shared/genui-parser"
import { MAX_GENUI_BYTES } from "@alook/shared/genui-preview"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import { copyTextWithFeedback } from "@/lib/clipboard"
import { registerAccountCacheResetHook } from "@/lib/community/account-cache-lifecycle"
import {
  evaluateGenUiProgram,
  isGenUiElement,
  type GenUiElementNode,
  type GenUiHostCapabilities,
} from "@alook/shared/genui-evaluator"
import { useGenUiSurfaceState } from "@/lib/community/genui/state"
import type { DecisionCardSubmitHandler } from "../decision-card"
import { renderGenUiNode } from "./genui-catalog"
import {
  buildGenUiReplyKey,
  GenUiCollapsedCard,
  GenUiExpandedReviewBar,
  readPersistedGenUiReply,
  writePersistedGenUiReply,
} from "./genui-collapsed-card"

const MAX_REPLY_CHARS = 1_000
const MAX_PARSED_GENUI_PROGRAMS = 64
const PRUNABLE_CONTAINERS = new Set(["Row", "Column", "div", "section", "Fragment"])
const inFlightReplies = new Set<string>()
const sentReplies = new Set<string>()
const pendingNonces = new Map<string, { text: string; nonce: string }>()
const parsedProgramCache = new Map<string, ReturnType<typeof validateGenUiSource>>()
const parsedProgramEncoder = new TextEncoder()

type ReplyState = {
  key: string
  status: "idle" | "sending" | "sent" | "error"
  text?: string
  title?: string
}

function readInitialReplyState(replyKey: string): ReplyState {
  const persisted = readPersistedGenUiReply(replyKey)
  return persisted
    ? { key: replyKey, status: "sent", text: persisted.text, title: persisted.title }
    : { key: replyKey, status: "idle" }
}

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
  sentReplies.clear()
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

function extractPlainText(node: unknown, budget = { remaining: 120 }): string {
  if (budget.remaining <= 0 || node === null || node === undefined || typeof node === "boolean") return ""
  if (typeof node === "string" || typeof node === "number") {
    const piece = String(node)
    budget.remaining -= piece.length
    return piece
  }
  if (Array.isArray(node)) return node.map((item) => extractPlainText(item, budget)).join("")
  if (isGenUiElement(node)) return node.children.map((c) => extractPlainText(c, budget)).join("")
  return ""
}

function extractGenUiTitle(node: unknown): string | undefined {
  let headingFallback: string | undefined
  const visit = (cur: unknown, depth: number): string | undefined => {
    if (depth > 16 || cur === null || cur === undefined || typeof cur === "boolean") return undefined
    if (Array.isArray(cur)) {
      for (const item of cur) {
        const hit = visit(item, depth + 1)
        if (hit) return hit
      }
      return undefined
    }
    if (!isGenUiElement(cur)) return undefined
    if (cur.tag === "Card" && typeof cur.props.title === "string" && cur.props.title.trim()) {
      return cur.props.title.trim()
    }
    if (!headingFallback && cur.tag === "Heading") {
      const text = extractPlainText(cur.children).replace(/\s+/g, " ").trim()
      if (text) headingFallback = text
    }
    for (const child of cur.children) {
      const hit = visit(child, depth + 1)
      if (hit) return hit
    }
    return undefined
  }
  return visit(node, 0) ?? headingFallback
}

function isEmptyRenderNode(node: unknown): boolean {
  return node === null || node === undefined || typeof node === "boolean"
    || (Array.isArray(node) && node.every(isEmptyRenderNode))
}

function pruneSubmittedGenUiTree(node: unknown): { node: unknown; pruned: boolean } {
  if (
    node === null
    || node === undefined
    || typeof node === "boolean"
    || typeof node === "string"
    || typeof node === "number"
  ) {
    return { node, pruned: false }
  }
  if (Array.isArray(node)) {
    const next: unknown[] = []
    let pruned = false
    for (const item of node) {
      const res = pruneSubmittedGenUiTree(item)
      if (res.pruned) pruned = true
      if (!isEmptyRenderNode(res.node)) next.push(res.node)
    }
    return { node: next, pruned }
  }
  if (!isGenUiElement(node)) return { node, pruned: false }
  if (node.tag === "Button" && node.sendReplyButton) return { node: null, pruned: true }

  const hadNonEmptyChild = node.children.some((c) => !isEmptyRenderNode(c))
  let anyPruned = false
  let trailingPruned = false
  const nextChildren: unknown[] = []
  for (const child of node.children) {
    const res = pruneSubmittedGenUiTree(child)
    if (res.pruned) anyPruned = true
    if (isEmptyRenderNode(res.node)) {
      if (res.pruned) trailingPruned = true
    } else {
      trailingPruned = false
      nextChildren.push(res.node)
    }
  }

  if (trailingPruned && nextChildren.length > 0) {
    const last = nextChildren[nextChildren.length - 1]
    if (isGenUiElement(last) && (last.tag === "Separator" || last.tag === "hr")) {
      nextChildren.pop()
    }
  }

  if (hadNonEmptyChild && anyPruned && nextChildren.length === 0 && PRUNABLE_CONTAINERS.has(node.tag)) {
    return { node: null, pruned: true }
  }

  if (!anyPruned) return { node, pruned: false }
  return {
    node: { ...node, children: nextChildren } satisfies GenUiElementNode,
    pruned: true,
  }
}

export function GenUiErrorCard({ title, detail, hint }: { title: string; detail: string; hint?: string }) {
  return (
    <div
      role="alert"
      data-genui-error=""
      data-base-ui-swipe-ignore="x"
      className={
        "flex min-w-0 items-start gap-2.5 rounded-xl border border-destructive/35 "
        + "bg-destructive/10 px-3.5 py-3 text-sm text-foreground"
      }
    >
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
  fallbackTitle = i18n.community_messages_genui_card_label(),
  expanded,
  onExpandedChange,
  toggleButtonRef,
}: {
  surfaceKey: string
  source: string
  messageId?: string
  viewerUserId?: string
  onSubmitReply?: DecisionCardSubmitHandler
  fallbackTitle?: string
  expanded?: boolean
  onExpandedChange?: (expanded: boolean, source?: "toggle" | "submit") => void
  toggleButtonRef?: Ref<HTMLButtonElement>
}) {
  const replyKey = buildGenUiReplyKey(messageId, surfaceKey, viewerUserId)
  const svgPrefix = useId().replace(/[^a-zA-Z0-9_-]/g, "")
  const [replyState, setReplyState] = useState<ReplyState>(() => readInitialReplyState(replyKey))
  const [uncontrolledExpandedKey, setUncontrolledExpandedKey] = useState<string | null>(null)
  const pendingFocusToggleRef = useRef(false)
  const internalToggleRef = useCallback((el: HTMLButtonElement | null) => {
    if (el && pendingFocusToggleRef.current) {
      pendingFocusToggleRef.current = false
      el.focus()
    }
  }, [])
  const resolvedToggleRef = toggleButtonRef ?? internalToggleRef
  const [eventError, setEventError] = useState<string | null>(null)
  const { surfaceState, revision } = useGenUiSurfaceState(surfaceKey)
  const validated = useMemo(() => getCachedValidatedGenUiSource(source), [source])

  const effectiveReplyState = useMemo(
    () => (replyState.key === replyKey ? replyState : readInitialReplyState(replyKey)),
    [replyKey, replyState],
  )

  const setExpanded = useCallback((next: boolean, sourceKind: "toggle" | "submit") => {
    if (onExpandedChange) {
      onExpandedChange(next, sourceKind)
      return
    }
    if (sourceKind === "toggle") pendingFocusToggleRef.current = true
    setUncontrolledExpandedKey(next && replyKey ? replyKey : null)
  }, [onExpandedChange, replyKey])

  const submitReply = useCallback((rawText: string, extractedTitle?: string) => {
    const sanitized = sanitizeGenUiReplyText(rawText)
    if (!sanitized) {
      toast.error(i18n.community_messages_genui_reply_empty())
      return
    }
    if (sanitized.length > MAX_REPLY_CHARS) {
      toast.error(
        i18n.community_messages_genui_reply_max_chars({
          max: MAX_REPLY_CHARS.toLocaleString(getLocale()),
        }),
      )
      return
    }
    if (!onSubmitReply || !messageId) {
      toast.info(i18n.community_messages_genui_readonly_disabled())
      return
    }
    if (inFlightReplies.has(replyKey)) return
    if (sentReplies.has(replyKey) || readPersistedGenUiReply(replyKey)) {
      toast.info(i18n.community_messages_genui_already_replied())
      return
    }
    const existing = pendingNonces.get(replyKey)
    const nonce = existing?.text === sanitized ? existing.nonce : generateReplyNonce()
    pendingNonces.set(replyKey, { text: sanitized, nonce })
    inFlightReplies.add(replyKey)
    setReplyState({ key: replyKey, status: "sending", text: sanitized })
    void onSubmitReply(messageId, sanitized, nonce)
      .then((receipt) => {
        pendingNonces.delete(replyKey)
        if (receipt.replyToId !== messageId && !receipt.queued) {
          const msg = i18n.community_messages_genui_link_error()
          setReplyState({ key: replyKey, status: "error", text: msg })
          toast.error(msg)
          return
        }
        const savedTitle = extractedTitle ?? fallbackTitle
        sentReplies.add(replyKey)
        writePersistedGenUiReply(replyKey, sanitized, savedTitle)
        setExpanded(false, "submit")
        setReplyState({ key: replyKey, status: "sent", text: sanitized, title: savedTitle })
        toast.success(i18n.community_shell_inbox_reply_sent())
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : community_messages_genui_reply_error()
        setReplyState({ key: replyKey, status: "error", text: msg })
        toast.error(msg)
      })
      .finally(() => { inFlightReplies.delete(replyKey) })
  }, [fallbackTitle, messageId, onSubmitReply, replyKey, setExpanded])

  const hostActions = useMemo<Omit<GenUiHostCapabilities, "sendReply">>(() => ({
    copy: (text: string) => {
      void copyTextWithFeedback(text, {
        onSuccess: () => toast.success(i18n.common_state_copied()),
        onError: () => toast.error(i18n.community_messages_genui_copy_error()),
      })
    },
    toast: (message: string, tone = "info") => {
      if (tone === "success") toast.success(message)
      else if (tone === "warning") toast.warning(message)
      else if (tone === "error") toast.error(message)
      else toast.info(message)
    },
  }), [])

  const evaluation = useMemo(() => {
    void revision
    if (!validated.ok) return null
    try {
      const titleBox: { value: string | undefined } = { value: undefined }
      const capabilities: GenUiHostCapabilities = {
        ...hostActions,
        sendReply: (rawText: string) => submitReply(rawText, titleBox.value),
      }
      const tree = evaluateGenUiProgram(validated.program, surfaceState, capabilities, {
        onEventError: (err) => setEventError(err.message),
      })
      titleBox.value = extractGenUiTitle(tree)
      return { ok: true as const, tree, extractedTitle: titleBox.value }
    } catch (error) {
      return { ok: false as const, message: error instanceof Error ? error.message : String(error) }
    }
  }, [validated, surfaceState, revision, hostActions, submitReply])

  const cardTitle = (evaluation?.ok ? evaluation.extractedTitle : undefined)
    ?? effectiveReplyState.title
    ?? fallbackTitle

  const isSent = effectiveReplyState.status === "sent" && Boolean(effectiveReplyState.text)
  const isExpanded = !isSent || (expanded !== undefined ? expanded : uncontrolledExpandedKey === replyKey)

  const renderedTree = useMemo(() => {
    if (!evaluation || !evaluation.ok) return null
    if (!isSent) return evaluation.tree
    return pruneSubmittedGenUiTree(evaluation.tree).node
  }, [evaluation, isSent])

  if (!validated.ok) {
    return (
      <GenUiErrorCard
        title={community_messages_genui_render_error_title()}
        detail={i18n.community_messages_genui_load_malformed()}
      />
    )
  }
  if (!evaluation || !evaluation.ok) {
    return (
      <GenUiErrorCard
        title={community_messages_genui_render_error_title()}
        detail={i18n.community_messages_genui_load_failed()}
      />
    )
  }

  if (isSent && !isExpanded) {
    return (
      <GenUiCollapsedCard
        title={cardTitle}
        replyText={effectiveReplyState.text ?? ""}
        toggleButtonRef={resolvedToggleRef}
        onExpand={() => setExpanded(true, "toggle")}
      />
    )
  }

  return (
    <div
      data-genui-surface=""
      data-base-ui-swipe-ignore="x"
      className="flex min-w-0 max-w-full flex-col gap-2"
    >
      {isSent && (
        <GenUiExpandedReviewBar
          title={cardTitle}
          replyText={effectiveReplyState.text ?? ""}
          toggleButtonRef={resolvedToggleRef}
          onCollapse={() => setExpanded(false, "toggle")}
        />
      )}
      {renderGenUiNode(renderedTree, svgPrefix, undefined, { count: 0 }, {
        disableSubmitButtons: effectiveReplyState.status === "sending",
      })}
      {(effectiveReplyState.status === "sending" || effectiveReplyState.status === "error") && (
        <div
          role="status"
          data-genui-reply-status={effectiveReplyState.status}
          className={
            "flex min-w-0 items-center gap-2 rounded-lg border border-border/70 "
            + "bg-muted/50 px-3 py-1.5 text-xs text-muted-foreground"
          }
        >
          {effectiveReplyState.status === "sending" && (
            <LoaderCircle className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
          )}
          {effectiveReplyState.status === "error" && (
            <OctagonAlert className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
          )}
          <span className="min-w-0 truncate">
            {effectiveReplyState.status === "sending"
              ? community_messages_genui_reply_sending()
              : effectiveReplyState.text || community_messages_genui_reply_error()}
          </span>
        </div>
      )}
      {eventError && (
        <GenUiErrorCard
          title={community_messages_genui_action_error_title()}
          detail={i18n.community_messages_genui_handler_error()}
        />
      )}
    </div>
  )
}
