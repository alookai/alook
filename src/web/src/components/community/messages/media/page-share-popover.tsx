"use client"

import { auth_mobile_copy_link } from "#paraglide/messages/auth_mobile_copy_link"
import { common_action_share } from "#paraglide/messages/common_action_share"
import { common_state_copied } from "#paraglide/messages/common_state_copied"
import {
  community_messages_artifact_can_edit,
} from "#paraglide/messages/community_messages_artifact_can_edit"
import { community_messages_artifact_close_label } from "#paraglide/messages/community_messages_artifact_close_label"
import {
  community_messages_artifact_open_public_link,
} from "#paraglide/messages/community_messages_artifact_open_public_link"
import { community_messages_artifact_public_link } from "#paraglide/messages/community_messages_artifact_public_link"
import {
  community_messages_artifact_public_link_desc,
} from "#paraglide/messages/community_messages_artifact_public_link_desc"
import {
  community_messages_artifact_public_link_page_desc,
} from "#paraglide/messages/community_messages_artifact_public_link_page_desc"
import {
  community_messages_artifact_remove_access,
} from "#paraglide/messages/community_messages_artifact_remove_access"
import { community_messages_artifact_send_to_chat } from "#paraglide/messages/community_messages_artifact_send_to_chat"
import {
  community_messages_artifact_send_to_chat_desc,
} from "#paraglide/messages/community_messages_artifact_send_to_chat_desc"
import {
  community_messages_artifact_share_loading_aria,
} from "#paraglide/messages/community_messages_artifact_share_loading_aria"
import { download_state_loading } from "#paraglide/messages/download_state_loading"
import { useState } from "react"
import { Check, ChevronRight, Copy, ExternalLink, Globe, Loader2, MessageSquare, X } from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import { openMessageExternalLink } from "@/components/community/messages/markdown/message-external-link"
import { ARTIFACT_TOOLBAR_ICON_OR_LABEL_BTN_CLASS } from "@/components/community/pages/page-loading-overlay"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { usePageSharePopover } from "@/hooks/community/use-page-share-popover"
import { describePageType, type AlookPageOpenTarget } from "@/lib/community/media/open-artifact"
import type { PageShareWriterSummary } from "@/lib/community/media/page-bundle-api"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { PageShareToChatDialog } from "./page-share-to-chat-dialog"

export type { PageShareWriterSummary }

function extractHandleTag(handle: string): string | null {
  const hashIdx = handle.lastIndexOf("#")
  return hashIdx >= 0 ? handle.slice(hashIdx) : null
}

interface PageSharePopoverPreviewProps {
  readonly defaultOpen?: boolean
  readonly canManageShare?: boolean
  readonly publicAccess: boolean
  readonly shareUrl?: string | null
  readonly loading?: boolean
  readonly error?: string | null
  readonly writers?: readonly PageShareWriterSummary[]
  readonly revokingUserIds?: readonly string[]
  readonly onRevokeWriter?: (userId: string) => void
  readonly onSendToChat?: () => void
}

export function PageSharePopover({
  pageId,
  page,
  canManageShare = true,
  preview,
}: {
  pageId: string
  page?: Pick<AlookPageOpenTarget, "id" | "type" | "title" | "excerpt"> | null
  canManageShare?: boolean
  preview?: PageSharePopoverPreviewProps
}) {
  const [sendDialogOpen, setSendDialogOpen] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(preview?.defaultOpen ?? true)
  const [previewPublic, setPreviewPublic] = useState(preview?.publicAccess ?? false)
  const [previewCopied, setPreviewCopied] = useState(false)
  const [previewWriters, setPreviewWriters] = useState<readonly PageShareWriterSummary[]>(
    () => preview?.writers ?? [],
  )
  const resolvedPage = page ?? { id: pageId, type: "page", title: community_messages_artifact_close_label() }
  const pageKind = describePageType(resolvedPage.type).kind
  const live = usePageSharePopover(pageId, { enabled: !preview && canManageShare, pageKind })
  const isHtmlPage = pageKind === "page" || pageKind === "game"
  const showPublicSection = preview ? (preview.canManageShare ?? canManageShare) : canManageShare
  const open = preview ? previewOpen : live.open
  const onOpenChange = preview ? setPreviewOpen : live.handleOpenChange
  const publicAccess = preview ? previewPublic : live.publicAccess
  const shareUrl = preview
    ? (previewPublic ? (preview.shareUrl ?? "https://page.alook.ai/p/launch-checklist") : null)
    : live.shareUrl
  const loading = preview ? Boolean(preview.loading) : live.loading
  const pending = preview ? false : live.pending
  const copied = preview ? previewCopied : live.copied
  const error = preview ? (preview.error ?? null) : live.error
  const hasShareData = preview ? !preview.loading : live.share !== null
  const writers: readonly PageShareWriterSummary[] = preview ? previewWriters : live.writers
  const revokingIds = new Set(preview ? (preview.revokingUserIds ?? []) : live.revokingUserIds)

  return (
    <>
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={common_action_share()}
              data-testid={tid.openArtifactShareTrigger}
              className={ARTIFACT_TOOLBAR_ICON_OR_LABEL_BTN_CLASS}
            />
          }
        >
          <Globe className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="hidden sm:inline">{common_action_share()}</span>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-80 p-2.5">
          <div className="flex flex-col gap-2">
            {showPublicSection && (
              <div className="flex flex-col gap-2.5 rounded-xl bg-muted/40 p-3 dark:bg-white/5">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-foreground">
                      {community_messages_artifact_public_link()}
                    </p>
                    <p className="mt-0.5 text-xs leading-snug text-muted-foreground">
                      {isHtmlPage
                        ? community_messages_artifact_public_link_page_desc()
                        : community_messages_artifact_public_link_desc()}
                    </p>
                  </div>
                  <Switch
                    data-testid={tid.openArtifactShareSwitch}
                    aria-label={community_messages_artifact_public_link()}
                    checked={publicAccess}
                    disabled={loading || pending}
                    onCheckedChange={(checked) => {
                      if (preview) setPreviewPublic(checked)
                      else void live.handleToggle(checked)
                    }}
                  />
                </div>

                {loading && !hasShareData && (
                  <div
                    role="status"
                    aria-label={community_messages_artifact_share_loading_aria()}
                    aria-busy="true"
                    className="flex flex-col gap-2"
                  >
                    <span className="sr-only">{download_state_loading()}</span>
                    <Skeleton aria-hidden="true" className="h-8 w-full rounded-lg" />
                    <Skeleton aria-hidden="true" className="h-8 w-full rounded-lg" />
                  </div>
                )}

                {error && <p role="alert" className="text-xs text-destructive">{error}</p>}

                {publicAccess && shareUrl && (
                  <div className="flex flex-col gap-2">
                    <div
                      data-testid={tid.openArtifactShareUrl}
                      className={cn(
                        "truncate rounded-lg bg-background/80 px-2.5 py-1.5",
                        "font-mono text-xs text-foreground select-all dark:bg-black/30",
                      )}
                      title={shareUrl}
                    >
                      {shareUrl}
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        data-testid={tid.openArtifactShareCopy}
                        className="flex-1 gap-1.5"
                        onClick={() => {
                          if (preview) setPreviewCopied(true)
                          else void live.handleCopy()
                        }}
                      >
                        {copied ? (
                          <Check className="size-3.5" aria-hidden="true" />
                        ) : (
                          <Copy className="size-3.5" aria-hidden="true" />
                        )}
                        <span>{copied ? common_state_copied() : auth_mobile_copy_link()}</span>
                      </Button>
                      <IconButton
                        type="button"
                        size="icon-sm"
                        variant="outline"
                        data-testid={tid.openArtifactShareOpen}
                        tooltip={community_messages_artifact_open_public_link()}
                        onClick={() => { void openMessageExternalLink({ href: shareUrl }) }}
                      >
                        <ExternalLink className="size-3.5" aria-hidden="true" />
                      </IconButton>
                    </div>
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              data-page-share-send-trigger=""
              onClick={() => {
                onOpenChange(false)
                if (preview) preview.onSendToChat?.()
                else setSendDialogOpen(true)
              }}
              className={cn(
                "flex w-full cursor-pointer items-center gap-2.5 rounded-xl bg-muted/40 px-3 py-2.5 text-left",
                "transition-colors hover:bg-muted/70 focus-visible:ring-2",
                "focus-visible:ring-ring focus-visible:outline-none",
                "dark:bg-white/5 dark:hover:bg-white/10",
              )}
            >
              <span
                className={cn(
                  "grid size-8 shrink-0 place-items-center rounded-lg",
                  "bg-background/80 text-primary dark:bg-white/10",
                )}
              >
                <MessageSquare className="size-4" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium leading-snug text-foreground">
                  {community_messages_artifact_send_to_chat()}
                </span>
                <span className="mt-0.5 block truncate text-xs leading-snug text-muted-foreground">
                  {community_messages_artifact_send_to_chat_desc()}
                </span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            </button>

            {showPublicSection && writers.length > 0 && (
              <div data-slot="page-share-writers" className="rounded-xl bg-muted/40 p-3 dark:bg-white/5">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="text-xs font-medium leading-snug text-foreground">
                    {community_messages_artifact_can_edit()}
                  </p>
                  <span className="shrink-0 text-xs leading-snug tabular-nums text-muted-foreground">
                    {writers.length}
                  </span>
                </div>
                <ScrollArea className="max-h-40">
                  <ul className="space-y-1.5 p-0.5">
                    {writers.map((writer) => {
                      const tag = extractHandleTag(writer.handle)
                      const revoking = revokingIds.has(writer.userId)
                      return (
                        <li
                          key={writer.userId}
                          data-slot="page-share-writer-row"
                          className="flex min-w-0 items-center gap-2"
                        >
                          <Avatar label={writer.displayName} seed={writer.userId} src={writer.avatarUrl} size={24} />
                          <span className="min-w-0 flex-1 truncate text-xs leading-snug" title={writer.handle}>
                            <span className="font-medium text-foreground">{writer.displayName}</span>
                            {tag && <span className="ml-1 text-muted-foreground">{tag}</span>}
                          </span>
                          <IconButton
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            disabled={revoking}
                            tooltip={community_messages_artifact_remove_access()}
                            onClick={() => {
                              if (preview) {
                                preview.onRevokeWriter?.(writer.userId)
                                setPreviewWriters((cur) => cur.filter((w) => w.userId !== writer.userId))
                              } else {
                                void live.handleRevokeWriter(writer.userId)
                              }
                            }}
                            className={cn(
                              "size-6 shrink-0 rounded-md text-muted-foreground",
                              "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                              "hover:bg-destructive/10 hover:text-destructive",
                            )}
                          >
                            {revoking ? (
                              <Loader2
                                className="size-3 animate-spin motion-reduce:animate-none"
                                aria-hidden="true"
                              />
                            ) : (
                              <X className="size-3" aria-hidden="true" />
                            )}
                          </IconButton>
                        </li>
                      )
                    })}
                  </ul>
                </ScrollArea>
              </div>
            )}
          </div>
        </PopoverContent>
      </Popover>
      {!preview && sendDialogOpen && (
        <PageShareToChatDialog open={sendDialogOpen} onOpenChange={setSendDialogOpen} page={resolvedPage} />
      )}
    </>
  )
}
