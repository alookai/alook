"use client"

import { auth_state_sending } from "#paraglide/messages/auth_state_sending"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_optional_note_aria } from "#paraglide/messages/common_optional_note_aria"
import { common_optional_note_placeholder } from "#paraglide/messages/common_optional_note_placeholder"
import {
  community_bots_memberships_empty_channels,
} from "#paraglide/messages/community_bots_memberships_empty_channels"
import { community_channels_dm_empty_label } from "#paraglide/messages/community_channels_dm_empty_label"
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
import { community_messages_picker_empty_search } from "#paraglide/messages/community_messages_picker_empty_search"
import {
  community_messages_picker_search_placeholder,
} from "#paraglide/messages/community_messages_picker_search_placeholder"
import { community_onboarding_agent_doc_label } from "#paraglide/messages/community_onboarding_agent_doc_label"
import { community_onboarding_gallery_slides } from "#paraglide/messages/community_onboarding_gallery_slides"
import { community_shell_feedback_send } from "#paraglide/messages/community_shell_feedback_send"
import { useMemo, useState } from "react"
import { toast } from "sonner"
import { BarChart3, File, FileText, Presentation } from "@/components/icons/lucide"
import {
  buildPreviewConversationPickerData,
  ConversationPickerBody,
  formatPickerTargetLabel,
  PickerTargetFooterSummary,
  selectSinglePickerTarget,
  type ConversationPickerPreviewSource,
  type ConversationPickerViewData,
} from "@/components/community/messages/conversation-picker-body"
import { PeoplePickerHeader } from "@/components/community/people-picker"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { useSharePageToChat } from "@/hooks/community/mutations/page-share"
import { useForwardPicker, type ForwardTarget } from "@/hooks/community/use-forward-picker"
import { useIsMobile } from "@/hooks/use-mobile"
import { toastApiError } from "@/lib/api/client"
import { describePageType, type AlookPageOpenTarget } from "@/lib/community/media/open-artifact"
import { isAbortError } from "@/lib/errors"
import { isImeConfirming } from "@/lib/ime"
import { cn } from "@/lib/utils"
import { useUiHandlers } from "@/stores/community"

type PageShareScope = "dms" | string

type PageShareToChatPreviewProps = ConversationPickerPreviewSource & Readonly<{
  initialScope?: PageShareScope
  initialSelectedId?: string
  initialNote?: string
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
  return <File className="size-4 shrink-0" aria-hidden="true" />
}

function localizedPageTypeLabel(kind: ReturnType<typeof describePageType>["kind"]): string {
  if (kind === "docs") return community_onboarding_agent_doc_label()
  if (kind === "slides") return community_onboarding_gallery_slides()
  if (kind === "dashboard") return community_messages_artifact_type_dashboard()
  return community_messages_artifact_close_label()
}

function resolveInitialPreviewTarget(preview: PageShareToChatPreviewProps): ForwardTarget | null {
  if (!preview.initialSelectedId) return null
  const all = [
    ...preview.quickPickTargets,
    ...preview.dmTargets,
    ...Object.values(preview.channelsByServer).flat(),
  ]
  const match = all.find((target) => target.id === preview.initialSelectedId)
  return match?.canWrite ? match : null
}

function PageShareToChatDialogFrame({
  open,
  onOpenChange,
  page,
  picker,
  query,
  onQueryChange,
  activeScope,
  onActiveScopeChange,
  initialSelected = null,
  initialNote = "",
  submitting,
  onSubmitTarget,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  page: Pick<AlookPageOpenTarget, "id" | "type" | "title" | "excerpt">
  picker: ConversationPickerViewData
  query: string
  onQueryChange: (value: string) => void
  activeScope: PageShareScope
  onActiveScopeChange: (scope: PageShareScope) => void
  initialSelected?: ForwardTarget | null
  initialNote?: string
  submitting: boolean
  onSubmitTarget: (target: ForwardTarget, note: string | undefined, close: () => void) => void
}) {
  const isMobile = useIsMobile()
  const [selectedTarget, setSelectedTarget] = useState<ForwardTarget | null>(initialSelected)
  const [note, setNote] = useState(initialNote)
  const typeInfo = describePageType(page.type)
  const sendDisabled = submitting || !selectedTarget?.canWrite

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      if (submitting) return
      onQueryChange("")
      setNote("")
      setSelectedTarget(null)
      onActiveScopeChange("dms")
    }
    onOpenChange(nextOpen)
  }

  const handleSubmit = () => {
    if (!selectedTarget || !selectedTarget.canWrite || submitting) return
    onSubmitTarget(selectedTarget, note.trim() || undefined, () => handleOpenChange(false))
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange} modal={isMobile || "trap-focus"}>
      <DialogContent
        data-page-share-dialog=""
        data-own-padding=""
        className={cn(
          "flex h-[calc(var(--app-overlay-safe-height,100dvh)*0.9)]",
          "max-h-[calc(var(--app-overlay-safe-height,100dvh)-2rem)]",
          "w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-132",
        )}
      >
        <PeoplePickerHeader title={community_messages_artifact_send_to_chat()} />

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

        <ConversationPickerBody
          open={open}
          picker={picker}
          query={query}
          onQueryChange={onQueryChange}
          activeScope={activeScope}
          onActiveScopeChange={onActiveScopeChange}
          isSelected={(id) => selectedTarget?.id === id}
          onSelect={(target) => setSelectedTarget((cur) => selectSinglePickerTarget(cur, target))}
          disabled={submitting}
          slotPrefix="page-share"
          searchTestId="page-share-search-input"
          searchPlaceholder={community_messages_picker_search_placeholder()}
          searchAriaLabel={community_messages_picker_search_placeholder()}
          targetTestId={(id) => `page-share-target-${id}`}
          quickPickTestId={(id) => `page-share-quick-pick-${id}`}
          railDmsTestId="page-share-rail-dms"
          railServerTestId={(id) => `page-share-rail-server-${id}`}
          emptySearchText={community_messages_picker_empty_search()}
          emptyDmsText={community_channels_dm_empty_label()}
          emptyChannelsText={community_bots_memberships_empty_channels()}
        />

        <div className="shrink-0 space-y-2.5 px-5 pt-3 pb-4">
          <Input
            data-page-share-note=""
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder={common_optional_note_placeholder()}
            maxLength={500}
            aria-label={common_optional_note_aria()}
            disabled={submitting}
            className="h-9 rounded-xl text-sm"
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !isImeConfirming(event) && !sendDisabled) {
                event.preventDefault()
                handleSubmit()
              }
            }}
          />

          <DialogFooter className="flex-row items-center justify-between gap-2 p-0 sm:justify-between">
            <PickerTargetFooterSummary target={selectedTarget} />
            <div className="flex shrink-0 items-center gap-2">
              <Button type="button" variant="outline" onClick={() => handleOpenChange(false)} disabled={submitting}>
                {common_action_cancel()}
              </Button>
              <Button
                type="button"
                data-page-share-send=""
                loading={submitting}
                loadingText={auth_state_sending()}
                disabled={sendDisabled}
                onClick={handleSubmit}
              >
                <span>{community_shell_feedback_send()}</span>
              </Button>
            </div>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function PreviewPageShareToChatDialog({
  open,
  onOpenChange,
  page,
  preview,
}: PageShareToChatDialogProps & { preview: PageShareToChatPreviewProps }) {
  const [query, setQuery] = useState("")
  const [activeScope, setActiveScope] = useState<PageShareScope>(preview.initialScope ?? "dms")
  const picker = useMemo(
    () => buildPreviewConversationPickerData(preview, query, activeScope),
    [activeScope, preview, query],
  )
  const initialSelected = useMemo(() => resolveInitialPreviewTarget(preview), [preview])

  return (
    <PageShareToChatDialogFrame
      open={open}
      onOpenChange={onOpenChange}
      page={page}
      picker={picker}
      query={query}
      onQueryChange={setQuery}
      activeScope={activeScope}
      onActiveScopeChange={setActiveScope}
      initialSelected={initialSelected}
      initialNote={preview.initialNote}
      submitting={Boolean(preview.sending)}
      onSubmitTarget={(target, note) => { void preview.onSend?.(target, note) }}
    />
  )
}

function LivePageShareToChatDialog({ open, onOpenChange, page, onShared }: PageShareToChatDialogProps) {
  const [query, setQuery] = useState("")
  const [activeScope, setActiveScope] = useState<PageShareScope>("dms")
  const shareMutation = useSharePageToChat()
  const uiHandlers = useUiHandlers()
  const picker = useForwardPicker({ open, query, activeScope })

  const handleSubmit = async (target: ForwardTarget, note: string | undefined, close: () => void) => {
    try {
      await shareMutation.mutateAsync({
        pageId: page.id,
        pageType: page.type,
        targetChannelId: target.id,
        targetKind: target.kind,
        note,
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
      onShared?.(target)
      close()
    } catch (error) {
      if (!isAbortError(error)) toastApiError(error, community_messages_artifact_share_failed())
    }
  }

  return (
    <PageShareToChatDialogFrame
      open={open}
      onOpenChange={onOpenChange}
      page={page}
      picker={picker}
      query={query}
      onQueryChange={setQuery}
      activeScope={activeScope}
      onActiveScopeChange={setActiveScope}
      submitting={shareMutation.isPending}
      onSubmitTarget={(target, note, close) => { void handleSubmit(target, note, close) }}
    />
  )
}

export function PageShareToChatDialog(props: PageShareToChatDialogProps) {
  return props.preview
    ? <PreviewPageShareToChatDialog {...props} preview={props.preview} />
    : <LivePageShareToChatDialog {...props} />
}
