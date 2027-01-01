"use client"

import { community_channels_dm_mention_creating } from "#paraglide/messages/community_channels_dm_mention_creating"
import { community_channels_forum_add_attachment } from "#paraglide/messages/community_channels_forum_add_attachment"
import { community_channels_forum_body_placeholder } from "#paraglide/messages/community_channels_forum_body_placeholder"
import { community_channels_forum_cancel_post } from "#paraglide/messages/community_channels_forum_cancel_post"
import {
  community_channels_forum_create_post_failed,
} from "#paraglide/messages/community_channels_forum_create_post_failed"
import { community_channels_forum_create_post_aria } from "#paraglide/messages/community_channels_forum_create_post_aria"
import { community_channels_forum_new_post_placeholder } from "#paraglide/messages/community_channels_forum_new_post_placeholder"
import { community_channels_forum_upload_file } from "#paraglide/messages/community_channels_forum_upload_file"
import { community_messages_annotate_action_add } from "#paraglide/messages/community_messages_annotate_action_add"
import { Input } from "@/components/ui/input"
import { useAtom, useCreateAtom, useCreateStore } from "@tanstack/react-store";
import { useCallback, useRef, useMemo, useEffect, useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import type { UploadFileArgs, UploadFileResult } from "@/lib/community/media/attachment-upload"
import { PlusCircle, Upload, X } from "@/components/icons/lucide";
import { Button } from "@/components/ui/button"
import { UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import { IconButton } from "@/components/ui/icon-button"
import { Kbd } from "@/components/ui/kbd"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useAutoReloadBlocker } from "@/hooks/use-auto-reload-blocker"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useUnsavedCloseGuard } from "@/hooks/use-unsaved-close-guard"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  flushForumTitleDraft,
  hasFailedForumTitleDraftWrite,
  readForumTitleDraft,
  scheduleForumTitleDraftWrite,
  writeForumTitleDraft,
} from "@/lib/community/forum-title-draft"
import { isImeConfirming, onEnterSubmit } from "@/lib/ime"
import { toastApiError } from "@/lib/api/client"
import { CHANNEL_ERROR_MAP } from "@/lib/community/channels/channel-error-map"
import { MAX_CHANNEL_NAME_LENGTH, type MentionType } from "@alook/shared"
import {
  Composer,
  type ComposerHandle,
  type ComposerProps,
  type SendAttachment,
} from "../../messages/composer/composer"
import type { Member } from "@/lib/community/models/people"
import { useUploadFile } from "@/hooks/community/mutations/uploads"
import { zipUploadResultsWithDimensions } from "@/lib/community/media/attachment-upload"

function ForumThreadAddMenu({ onUpload }: { onUpload: () => void }) {
  const hoverCapable = useHoverCapable()
  const triggerButton = (
    <Button variant="ghost" size="icon"
      type="button"
      className="grid size-8 place-items-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground"
      aria-label={community_messages_annotate_action_add()}
    />
  )
  return (
    <DropdownMenu>
      {hoverCapable ? (
        <Tooltip>
          <DropdownMenuTrigger render={<TooltipTrigger render={triggerButton} />}>
            <PlusCircle className="size-5" />
          </DropdownMenuTrigger>
          <TooltipContent>{community_channels_forum_add_attachment()}</TooltipContent>
        </Tooltip>
      ) : (
        <DropdownMenuTrigger render={triggerButton}>
          <PlusCircle className="size-5" />
        </DropdownMenuTrigger>
      )}
      <DropdownMenuContent side="top" align="start" className="w-44">
        <DropdownMenuItem onClick={onUpload}>
          <Upload className="size-4" /> {community_channels_forum_upload_file()}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// A forum post's body IS the first message in its thread — content plus any
// attachments and the audience-broadcast `mentionType` extracted from the body
// text. Tags are added AFTER creation from the post card's tag dialog, not here.
export type NewForumThread = {
  assertActive?: (() => void) & { signal: AbortSignal }
  nonce: string
  name: string
  content: string
  attachments?: UploadFileResult[]
  mentionType?: MentionType
  onCreated?: () => void
}

export function CreateForumThread({
  forumChannelId,
  members,
  mentionCandidates,
  channelRefCandidates,
  channelRefCandidateSource,
  onCancel,
  onCreatePost,
}: {
  // The parent forum channel's id — used as the upload target so R2 objects
  // live under the same access-scope as the post.
  forumChannelId: string
  members: Member[]
  mentionCandidates?: ComposerProps["mentionCandidates"]
  channelRefCandidates?: ComposerProps["channelRefCandidates"]
  channelRefCandidateSource?: ComposerProps["channelRefCandidateSource"]
  onCancel: () => void
  // Async — the page owns the mutation call + `enterThread` navigation. This
  // handler either resolves (success — child clears its state) or rejects
  // (failure — child toasts and preserves state for retry).
  onCreatePost: (post: NewForumThread) => Promise<void>
}) {
  const [title, setTitleState] = useState(() => readForumTitleDraft(forumChannelId))
  const titleComposingRef = useRef(false)
  const setTitle = useCallback((next: string, immediate = false) => {
    setTitleState(next)
    if (immediate) {
      writeForumTitleDraft(forumChannelId, next)
    } else if (!titleComposingRef.current) {
      scheduleForumTitleDraftWrite(forumChannelId, next)
    }
  }, [forumChannelId, setTitleState])
  const [bodyHasContent, setBodyHasContent] = useAtom(useCreateAtom(false))
  const client = useQueryClient()
  const scopeId = useMemo(() => crypto.randomUUID(), [])
  const source = useCommunityViewSource(`forum-compose:${scopeId}`)
  const nonce = useCreateStore({ value: crypto.randomUUID() })
  const bodyComposerRef = useRef<ComposerHandle>(null)
  const uploadFile = useUploadFile({ gcTime: Infinity })
  const key = ["community", "forum-compose", scopeId]
  const canSubmit = title.trim().length > 0 && bodyHasContent
  const clearUploadReceipts = useCallback(() => {
    for (const mutation of client.getMutationCache().findAll({ mutationKey: ["community", "file-upload"], predicate: (mutation) => (mutation.state.variables as UploadFileArgs | undefined)?.receiptScope === scopeId })) client.getMutationCache().remove(mutation)
  }, [client, scopeId])
  useEffect(() => () => {
    clearUploadReceipts()
    flushForumTitleDraft(forumChannelId)
  }, [clearUploadReceipts, forumChannelId])
  const resetAfterSubmit = useCallback(() => {
    clearUploadReceipts()
    nonce.setState(() => ({ value: crypto.randomUUID() }))
    bodyComposerRef.current?.resetAfterSubmit()
    setTitle("", true)
  }, [clearUploadReceipts, nonce, setTitle])
  const command = useMutation({ mutationKey: key, gcTime: 0,
    mutationFn: async ({ markdown, title, attachments, mentionType, nonce, original }: { markdown: string; title: string; attachments: SendAttachment[]; mentionType?: MentionType; nonce: string; original: ReturnType<typeof source.capture> }) => {
      original()
      const results = await Promise.all(attachments.map(async (attachment) => {
        const cached = client.getMutationCache().findAll({ mutationKey: ["community", "file-upload"], status: "success", predicate: (mutation) => {
          const input = mutation.state.variables as UploadFileArgs | undefined
          return input?.receiptScope === scopeId && input.file === attachment.file && input.width === attachment.width && input.height === attachment.height && input.assertActive?.signal === original.signal
        } }).at(-1)?.state.data as UploadFileResult | undefined
        if (cached) return cached
        return uploadFile.mutateAsync({ target: { channelId: forumChannelId }, receiptScope: scopeId, assertActive: original, ...attachment })
      }))
      original()
      const uploaded = zipUploadResultsWithDimensions(results, attachments)
      let didReset = false
      const resetOnce = () => {
        if (didReset) return
        didReset = true
        resetAfterSubmit()
      }
      await onCreatePost({
        nonce,
        name: title,
        content: markdown,
        attachments: uploaded.length ? uploaded : undefined,
        mentionType,
        assertActive: original,
        onCreated: resetOnce,
      })
      return { didReset }
    },
    onSuccess: (result, input) => {
      if (result?.didReset) return
      try { input.original() } catch { return }
      resetAfterSubmit()
    },
    onError: (error, input) =>
      toastApiError(error, community_channels_forum_create_post_failed(), {
        assertActive: input.original,
        map: CHANNEL_ERROR_MAP,
      }),
  })
  const isSubmitting = command.isPending
  const dirty = title.trim().length > 0 || bodyHasContent
  useAutoReloadBlocker(() => dirty || isSubmitting || hasFailedForumTitleDraftWrite(forumChannelId))
  const closeGuard = useUnsavedCloseGuard({
    dirty,
    disabled: isSubmitting,
    onClose: () => {
      writeForumTitleDraft(forumChannelId, "")
      bodyComposerRef.current?.resetAfterSubmit()
      source.retire()
      onCancel()
    },
  })
  const onCancelGuarded = () => {
    if (client.getMutationCache().findAll({ mutationKey: key, status: "pending" }).length) return
    closeGuard.requestClose()
  }
  const focusBody = () => bodyComposerRef.current?.focusEditor()
  const doSubmit = async (markdown: string, attachments: SendAttachment[] | undefined, mentionType: MentionType | undefined) => {
    if (!canSubmit || client.getMutationCache().findAll({ mutationKey: key, status: "pending" }).length) return
    const original = source.capture()
    original()
    try { await command.mutateAsync({ markdown, title: title.trim(), attachments: attachments ?? [], mentionType, nonce: nonce.get().value, original }) } catch {}
  }

  const handleBodySubmit = (markdown: string, attachments: SendAttachment[] | undefined, mentionType: MentionType | undefined) => {
    void doSubmit(markdown, attachments, mentionType)
  }

  return (
    <>
      <div
        role="region"
        aria-label={community_channels_forum_create_post_aria()}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !e.defaultPrevented && !isImeConfirming(e)) {
            e.stopPropagation()
            onCancelGuarded()
          }
        }}
        className="alook-tray-enter origin-top flex w-full min-w-0 shrink-0 flex-col bg-muted/25 px-4 py-3"
      >
        <div className="flex items-center gap-2 px-2">
          <Input variant="frameless"
            value={title}
            onCompositionStart={() => { titleComposingRef.current = true }}
            onCompositionEnd={(e) => {
              titleComposingRef.current = false
              scheduleForumTitleDraftWrite(forumChannelId, e.currentTarget.value)
            }}
            onBlur={(e) => {
              if (titleComposingRef.current) {
                titleComposingRef.current = false
                writeForumTitleDraft(forumChannelId, e.currentTarget.value)
              } else {
                flushForumTitleDraft(forumChannelId)
              }
            }}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(event) => onEnterSubmit(focusBody, { onEscape: onCancelGuarded })(event)}
            placeholder={community_channels_forum_new_post_placeholder()}
            autoFocus
            maxLength={MAX_CHANNEL_NAME_LENGTH}
            className="w-full min-w-0 bg-transparent text-2xl font-semibold outline-none placeholder:text-muted-foreground"
          />
          <IconButton variant="ghost" size="icon-sm"
            type="button"
            onClick={onCancelGuarded}
            className="grid size-6 shrink-0 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            tooltip={community_channels_forum_cancel_post()}
          >
            <X className="size-5" />
          </IconButton>
        </div>
        <Composer
          sendContract="deferred"
          ref={bodyComposerRef}
          mode="forumThreadBody"
          hideAttach
          channel=""
          context="channel"
          members={members}
          mentionCandidates={mentionCandidates}
          channelRefCandidates={channelRefCandidates ?? []}
          channelRefCandidateSource={channelRefCandidateSource}
          placeholder={community_channels_forum_body_placeholder()}
          draftKey={`forum-post:${forumChannelId}`}
          onDeferredSubmit={handleBodySubmit}
          onDirty={setBodyHasContent}
        />
        <div className="mt-2 flex items-center gap-3">
          <ForumThreadAddMenu onUpload={() => bodyComposerRef.current?.openFilePicker()} />
          <span className="ml-auto flex items-center gap-1 text-xs text-muted-foreground">
            <Kbd>⌘/Ctrl</Kbd>
            <span>+</span>
            <Kbd>⏎</Kbd>
          </span>
          <Button
            size="sm"
            onClick={() => bodyComposerRef.current?.submitNow()}
            disabled={!canSubmit || isSubmitting}
          >
            {isSubmitting
              ? community_channels_dm_mention_creating()
              : community_channels_forum_create_post_aria()}
          </Button>
        </div>
      </div>
      {dirty || closeGuard.confirmOpen ? (
        <UnsavedChangesDialog
          open={closeGuard.confirmOpen}
          onKeepEditing={closeGuard.cancelDiscard}
          onDiscard={closeGuard.confirmDiscard}
        />
      ) : null}
    </>
  )
}
