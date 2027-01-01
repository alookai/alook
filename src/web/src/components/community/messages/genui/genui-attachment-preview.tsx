"use client"

import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { community_messages_genui_card_label } from "#paraglide/messages/community_messages_genui_card_label"
import { community_messages_genui_load_error } from "#paraglide/messages/community_messages_genui_load_error"
import { community_messages_genui_loading_aria } from "#paraglide/messages/community_messages_genui_loading_aria"
import { errors_lazy_target_interactive_card } from "#paraglide/messages/errors_lazy_target_interactive_card"
import { useCallback, useRef, useState } from "react"
import { LayoutGrid } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { MAX_GENUI_BYTES } from "@alook/shared/genui-preview"
import { useIsShareImage } from "@/components/remote-image/share-image-context"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { applicationKey, assertApplicationOwner, captureApplicationOwner, useApplicationOwner } from "@/lib/application-owner"
import {
  loadGenUiSource,
  readGenUiMemorySource,
} from "@/lib/community/media/genui-source-cache"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { usePreloadWhen } from "@/hooks/use-preload-when"
import type { FileAttachment } from "@/lib/community/models/message"
import type { DecisionCardSubmitHandler } from "../decision-card"
import {
  buildGenUiReplyKey,
  formatGenUiFallbackTitle,
  GenUiCollapsedCard,
  readPersistedGenUiReply,
} from "./genui-collapsed-card"

const GENUI_SOURCE_GC_TIME_MS = 30 * 60_000

function GenUiLoadingFallback({ filename }: { filename?: string }) {
  return (
    <div
      role="status"
      aria-label={community_messages_genui_loading_aria()}
      data-genui-preview=""
      data-base-ui-swipe-ignore="x"
      className="flex flex-col gap-2 rounded-xl border border-border bg-card p-4"
    >
      {filename ? <div className="truncate text-xs text-muted-foreground">{filename}</div> : <Skeleton className="h-4 w-40" />}
      <Skeleton className="h-16 w-full" />
      <Skeleton className="h-8 w-28" />
    </div>
  )
}

const lazyGenUiRenderer = createPreloadableLazy(
  () => import("./genui-surface-renderer").then((mod) => mod.GenUiSurfaceRenderer),
  () => <GenUiLoadingFallback />,
  { compact: true, stage: "interactive card", displayLabel: errors_lazy_target_interactive_card },
)
const LazyGenUiSurfaceRenderer = lazyGenUiRenderer.Component

async function fetchGenUiSource(url: string, signal?: AbortSignal): Promise<string> {
  const res = await fetch(url, { credentials: "include", signal })
  if (!res.ok) throw new Error("Couldn’t load this card. Check your connection and try again.")
  const text = await res.text()
  if (new TextEncoder().encode(text).byteLength > MAX_GENUI_BYTES) {
    throw new Error("This interactive card is too large to open.")
  }
  return text
}

export function GenUiAttachmentPreview({
  attachment,
  messageId,
  viewerUserId,
  onSubmitReply,
  inlineSource,
}: {
  attachment: FileAttachment & { id: string }
  messageId?: string
  viewerUserId?: string
  onSubmitReply?: DecisionCardSubmitHandler
  inlineSource?: string
}) {
  const owner = useApplicationOwner()
  const shareMode = useIsShareImage()
  const surfaceKey = `${messageId ?? "msg"}:${attachment.id}`
  const resolvedViewerUserId = viewerUserId?.trim()
    || (owner.userId && owner.userId !== "public" ? owner.userId : undefined)
  const replyKey = buildGenUiReplyKey(messageId, surfaceKey, resolvedViewerUserId)
  const fallbackTitle = formatGenUiFallbackTitle(attachment.name)
  const persistedReply = shareMode ? null : readPersistedGenUiReply(replyKey)
  const [expandedForKey, setExpandedForKey] = useState<string | null>(null)
  const pendingFocusToggleRef = useRef(false)
  const toggleButtonRef = useCallback((el: HTMLButtonElement | null) => {
    if (el && pendingFocusToggleRef.current) {
      pendingFocusToggleRef.current = false
      el.focus()
    }
  }, [])
  const deferMountToCollapsed = Boolean(persistedReply) && expandedForKey !== replyKey

  const memorySource = !shareMode && !deferMountToCollapsed && inlineSource === undefined
    ? readGenUiMemorySource(owner.queryClient, attachment.id)
    : undefined

  const query = useQuery({
    queryKey: applicationKey(owner, "genui-source", attachment.id, attachment.url),
    enabled: !shareMode && !deferMountToCollapsed && inlineSource === undefined && Boolean(attachment.url),
    staleTime: Infinity,
    gcTime: GENUI_SOURCE_GC_TIME_MS,
    retry: false,
    initialData: memorySource,
    queryFn: ({ signal }) => {
      void lazyGenUiRenderer.preload().catch(() => undefined)
      const token = captureApplicationOwner(owner)
      return loadGenUiSource(
        owner.queryClient,
        owner.userId,
        attachment.id,
        attachment.url,
        () => fetchGenUiSource(attachment.url, signal),
        () => assertApplicationOwner(token, signal),
      )
    },
  }, owner.queryClient)

  const shouldPreloadRenderer = !shareMode && !deferMountToCollapsed && (
    memorySource !== undefined || inlineSource !== undefined || query.data !== undefined
  )
  usePreloadWhen(shouldPreloadRenderer, lazyGenUiRenderer.preload)

  if (shareMode) {
    return (
      <div data-share-genui-preview="" className="my-1 flex items-center gap-2.5 rounded-lg border border-border bg-secondary/50 px-3 py-2 text-xs text-foreground">
        <LayoutGrid className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{attachment.name}</div>
          <div className="text-xs text-muted-foreground">{community_messages_genui_card_label()}</div>
        </div>
      </div>
    )
  }

  if (deferMountToCollapsed && persistedReply) {
    return (
      <div
        data-genui-preview=""
        data-base-ui-swipe-ignore="x"
        data-genui-attachment-id={attachment.id}
        className="my-2 block w-full min-w-0 max-w-full"
      >
        <GenUiCollapsedCard
          title={persistedReply.title ?? fallbackTitle}
          replyText={persistedReply.text}
          toggleButtonRef={toggleButtonRef}
          onExpand={() => {
            pendingFocusToggleRef.current = true
            void lazyGenUiRenderer.preload().catch(() => undefined)
            setExpandedForKey(replyKey)
          }}
        />
      </div>
    )
  }

  if (inlineSource === undefined && query.isPending) return <GenUiLoadingFallback filename={attachment.name} />
  if (inlineSource === undefined && query.isError) {
    return (
      <div role="alert" data-genui-error="" data-base-ui-swipe-ignore="x" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/40 px-3.5 py-2.5 text-sm text-muted-foreground">
        <span>{community_messages_genui_load_error()}</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void query.refetch()}
        >
          {common_action_retry()}
        </Button>
      </div>
    )
  }

  const source = inlineSource ?? query.data
  if (!source) return null

  return (
    <div
      data-genui-preview=""
      data-base-ui-swipe-ignore="x"
      data-genui-attachment-id={attachment.id}
      className="my-2 block w-full min-w-0 max-w-full"
    >
      <LazyGenUiSurfaceRenderer
        surfaceKey={surfaceKey}
        source={source}
        messageId={messageId}
        viewerUserId={resolvedViewerUserId}
        onSubmitReply={onSubmitReply}
        fallbackTitle={fallbackTitle}
        expanded={expandedForKey === replyKey}
        toggleButtonRef={toggleButtonRef}
        onExpandedChange={(next, sourceKind) => {
          if (sourceKind === "toggle") pendingFocusToggleRef.current = true
          setExpandedForKey(next && replyKey ? replyKey : null)
        }}
        loadControl={{ fallback: <GenUiLoadingFallback filename={attachment.name} /> }}
      />
    </div>
  )
}
