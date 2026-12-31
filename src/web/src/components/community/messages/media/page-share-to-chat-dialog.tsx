"use client"

import { community_messages_action_open } from "#paraglide/messages/community_messages_action_open"
import { community_messages_artifact_close_label } from "#paraglide/messages/community_messages_artifact_close_label"
import { community_messages_artifact_send_to_chat } from "#paraglide/messages/community_messages_artifact_send_to_chat"
import {
  community_messages_artifact_share_failed,
} from "#paraglide/messages/community_messages_artifact_share_failed"
import {
  community_messages_artifact_share_sent_to,
} from "#paraglide/messages/community_messages_artifact_share_sent_to"
import {
  community_messages_artifact_type_dashboard,
} from "#paraglide/messages/community_messages_artifact_type_dashboard"
import {
  community_messages_artifact_type_game,
} from "#paraglide/messages/community_messages_artifact_type_game"
import { community_onboarding_agent_doc_label } from "#paraglide/messages/community_onboarding_agent_doc_label"
import { community_onboarding_gallery_slides } from "#paraglide/messages/community_onboarding_gallery_slides"
import { toast } from "sonner"
import { BarChart3, File, FileText, Gamepad2, Presentation } from "@/components/icons/lucide"
import { formatPickerTargetLabel } from "@/components/community/messages/conversation-picker-body"
import {
  ConversationPickerDialogShell,
  type ConversationPickerDialogPreview,
  type ConversationPickerDialogShellProps,
} from "@/components/community/messages/conversation-picker-dialog-shell"
import { useSharePageToChat } from "@/hooks/community/mutations/page-share"
import type { ForwardTarget } from "@/hooks/community/use-forward-picker"
import { toastApiError } from "@/lib/api/client"
import { describePageType, type AlookPageOpenTarget } from "@/lib/community/media/open-artifact"
import { isAbortError } from "@/lib/errors"
import { cn } from "@/lib/utils"
import { useUiHandlers } from "@/stores/community"

type PageShareToChatPreviewProps = ConversationPickerDialogPreview & Readonly<{
  sending?: boolean
  onSend?: (target: ForwardTarget, note?: string) => Promise<boolean> | boolean | void
}>

interface PageShareToChatDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  page: Pick<AlookPageOpenTarget, "id" | "type" | "title" | "excerpt">
  onShared?: (target: ForwardTarget) => void
  preview?: PageShareToChatPreviewProps
}

function PageTypeIcon({ kind }: { kind: ReturnType<typeof describePageType>["kind"] }) {
  if (kind === "docs") return <FileText className="size-4 shrink-0" aria-hidden="true" />
  if (kind === "slides") return <Presentation className="size-4 shrink-0" aria-hidden="true" />
  if (kind === "dashboard") return <BarChart3 className="size-4 shrink-0" aria-hidden="true" />
  if (kind === "game") return <Gamepad2 className="size-4 shrink-0" aria-hidden="true" />
  return <File className="size-4 shrink-0" aria-hidden="true" />
}

function localizedPageTypeLabel(kind: ReturnType<typeof describePageType>["kind"]): string {
  if (kind === "docs") return community_onboarding_agent_doc_label()
  if (kind === "slides") return community_onboarding_gallery_slides()
  if (kind === "dashboard") return community_messages_artifact_type_dashboard()
  if (kind === "game") return community_messages_artifact_type_game()
  return community_messages_artifact_close_label()
}

function PageSharePreviewCard({ page }: { page: PageShareToChatDialogProps["page"] }) {
  const typeInfo = describePageType(page.type)
  return (
    <div className="shrink-0 px-5 pt-2.5 pb-1">
      <div
        data-page-share-preview=""
        className="flex items-center gap-2.5 rounded-xl bg-muted/40 px-3 py-2 dark:bg-white/5"
      >
        <span
          className={cn(
            "grid size-8 shrink-0 place-items-center rounded-lg",
            "bg-background/80 text-foreground dark:bg-white/10",
          )}
        >
          <PageTypeIcon kind={typeInfo.kind} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-semibold leading-snug text-foreground">
            {page.title}
          </span>
          <span className="mt-0.5 block truncate text-xs leading-snug text-muted-foreground">
            {localizedPageTypeLabel(typeInfo.kind)}
          </span>
        </span>
      </div>
    </div>
  )
}

function buildPageShareShellProps(
  props: Pick<PageShareToChatDialogProps, "open" | "onOpenChange" | "page" | "preview">,
): Omit<ConversationPickerDialogShellProps, "submitting" | "onSubmit"> {
  return {
    open: props.open,
    onOpenChange: props.onOpenChange,
    title: community_messages_artifact_send_to_chat(),
    preview: <PageSharePreviewCard page={props.page} />,
    slotPrefix: "page-share",
    dialogAttrs: { "data-page-share-dialog": "" },
    searchTestId: "page-share-search-input",
    noteAttrs: { "data-page-share-note": "" },
    submitAttrs: { "data-page-share-send": "" },
    previewData: props.preview,
  }
}

function LivePageShareToChatDialog(props: PageShareToChatDialogProps) {
  const shareMutation = useSharePageToChat()
  const uiHandlers = useUiHandlers()

  return (
    <ConversationPickerDialogShell
      {...buildPageShareShellProps(props)}
      submitting={shareMutation.isPending}
      onSubmit={async (target, note, close) => {
        try {
          await shareMutation.mutateAsync({
            pageId: props.page.id,
            pageType: props.page.type,
            targetChannelId: target.id,
            targetKind: target.kind,
            note: note.trim() || undefined,
          })
          const openAction = uiHandlers.navigatePath
            ? {
                label: community_messages_action_open(),
                onClick: () => {
                  uiHandlers.cancelPendingNavigation?.()
                  uiHandlers.navigatePath?.(target.href)
                },
              }
            : undefined
          toast.success(
            community_messages_artifact_share_sent_to({ target: formatPickerTargetLabel(target) }),
            openAction ? { action: openAction } : undefined,
          )
          props.onShared?.(target)
          close()
        } catch (error) {
          if (!isAbortError(error)) toastApiError(error, community_messages_artifact_share_failed())
        }
      }}
    />
  )
}

export function PageShareToChatDialog(props: PageShareToChatDialogProps) {
  if (props.preview) {
    const preview = props.preview
    return (
      <ConversationPickerDialogShell
        {...buildPageShareShellProps(props)}
        submitting={Boolean(preview.sending)}
        onSubmit={(target, note) => {
          void preview.onSend?.(target, note.trim() || undefined)
        }}
      />
    )
  }
  return <LivePageShareToChatDialog {...props} />
}
