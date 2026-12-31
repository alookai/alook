"use client"

import { auth_state_sending } from "#paraglide/messages/auth_state_sending"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_optional_note_aria } from "#paraglide/messages/common_optional_note_aria"
import { common_optional_note_placeholder } from "#paraglide/messages/common_optional_note_placeholder"
import {
  community_bots_memberships_empty_channels,
} from "#paraglide/messages/community_bots_memberships_empty_channels"
import { community_channels_dm_empty_label } from "#paraglide/messages/community_channels_dm_empty_label"
import { community_messages_picker_empty_search } from "#paraglide/messages/community_messages_picker_empty_search"
import {
  community_messages_picker_search_placeholder,
} from "#paraglide/messages/community_messages_picker_search_placeholder"
import { community_shell_feedback_send } from "#paraglide/messages/community_shell_feedback_send"
import { useMemo, useState, type ReactNode } from "react"
import { PeoplePickerHeader } from "@/components/community/people-picker"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { useForwardPicker, type ForwardTarget } from "@/hooks/community/use-forward-picker"
import { useIsMobile } from "@/hooks/use-mobile"
import { isImeConfirming } from "@/lib/ime"
import { cn } from "@/lib/utils"
import {
  buildPreviewConversationPickerData,
  ConversationPickerBody,
  PickerTargetFooterSummary,
  selectSinglePickerTarget,
  type ConversationPickerPreviewSource,
} from "./conversation-picker-body"

export type ConversationPickerScope = "dms" | string

export type ConversationPickerDialogPreview = ConversationPickerPreviewSource & Readonly<{
  initialScope?: ConversationPickerScope
  initialSelectedId?: string
  initialNote?: string
}>

type DataAttributes = Readonly<Omit<Record<`data-${string}`, string>, "data-slot">>

export interface ConversationPickerDialogShellProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  subtitle?: string
  preview?: ReactNode
  footerTop?: ReactNode
  slotPrefix: "forward" | "share-in" | "page-share"
  dialogAttrs?: DataAttributes
  searchTestId: string
  searchPlaceholder?: string
  searchAriaLabel?: string
  targetTestId?: (id: string) => string
  emptySearchText?: string
  emptyDmsText?: string
  emptyChannelsText?: string | ((activeServerName: string | undefined) => string)
  noteAttrs?: DataAttributes
  submitAttrs?: DataAttributes
  submitLabel?: string
  submittingLabel?: string
  submitIcon?: ReactNode
  submitting: boolean
  submitBlocked?: boolean
  onSubmit: (target: ForwardTarget, note: string, close: () => void) => void | Promise<void>
  previewData?: ConversationPickerDialogPreview
}

function resolveInitialPreviewTarget(preview?: ConversationPickerDialogPreview): ForwardTarget | null {
  if (!preview?.initialSelectedId) return null
  const all = [
    ...preview.quickPickTargets,
    ...preview.dmTargets,
    ...Object.values(preview.channelsByServer).flat(),
  ]
  const match = all.find((target) => target.id === preview.initialSelectedId)
  return match?.canWrite ? match : null
}

type BodyBridgeProps = Omit<Parameters<typeof ConversationPickerBody>[0], "picker">

function PreviewPickerBody({
  previewData,
  ...bodyProps
}: BodyBridgeProps & { previewData: ConversationPickerDialogPreview }) {
  const picker = useMemo(
    () => buildPreviewConversationPickerData(previewData, bodyProps.query, bodyProps.activeScope),
    [bodyProps.activeScope, bodyProps.query, previewData],
  )
  return <ConversationPickerBody {...bodyProps} picker={picker} />
}

function LivePickerBody(bodyProps: BodyBridgeProps) {
  const picker = useForwardPicker({
    open: bodyProps.open,
    query: bodyProps.query,
    activeScope: bodyProps.activeScope,
  })
  return <ConversationPickerBody {...bodyProps} picker={picker} />
}

export function ConversationPickerDialogShell(props: ConversationPickerDialogShellProps) {
  const isMobile = useIsMobile()
  const [query, setQuery] = useState("")
  const [activeScope, setActiveScope] = useState<ConversationPickerScope>(
    props.previewData?.initialScope ?? "dms",
  )
  const [selectedTarget, setSelectedTarget] = useState<ForwardTarget | null>(
    () => resolveInitialPreviewTarget(props.previewData),
  )
  const [note, setNote] = useState(props.previewData?.initialNote ?? "")
  const submitDisabled = props.submitting || Boolean(props.submitBlocked) || !selectedTarget?.canWrite

  const resetAndClose = () => {
    setQuery("")
    setNote("")
    setSelectedTarget(null)
    setActiveScope("dms")
    props.onOpenChange(false)
  }

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      if (props.submitting) return
      resetAndClose()
      return
    }
    props.onOpenChange(nextOpen)
  }

  const handleSubmit = () => {
    if (!selectedTarget || submitDisabled) return
    void props.onSubmit(selectedTarget, note, resetAndClose)
  }

  const searchPlaceholder = props.searchPlaceholder ?? community_messages_picker_search_placeholder()
  const bodyProps: BodyBridgeProps = {
    open: props.open,
    query,
    onQueryChange: setQuery,
    activeScope,
    onActiveScopeChange: setActiveScope,
    isSelected: (id) => selectedTarget?.id === id,
    onSelect: (target) => setSelectedTarget((cur) => selectSinglePickerTarget(cur, target)),
    disabled: props.submitting,
    slotPrefix: props.slotPrefix,
    searchTestId: props.searchTestId,
    searchPlaceholder,
    searchAriaLabel: props.searchAriaLabel ?? searchPlaceholder,
    targetTestId: props.targetTestId,
    emptySearchText: props.emptySearchText ?? community_messages_picker_empty_search(),
    emptyDmsText: props.emptyDmsText ?? community_channels_dm_empty_label(),
    emptyChannelsText: props.emptyChannelsText ?? community_bots_memberships_empty_channels(),
  }

  return (
    <Dialog open={props.open} onOpenChange={handleOpenChange} modal={isMobile || "trap-focus"}>
      <DialogContent
        {...props.dialogAttrs}
        data-own-padding=""
        className={cn(
          "flex h-[calc(var(--app-overlay-safe-height,100dvh)*0.9)]",
          "max-h-[calc(var(--app-overlay-safe-height,100dvh)-2rem)]",
          "w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-132",
        )}
      >
        <PeoplePickerHeader title={props.title} subtitle={props.subtitle} />
        {props.preview}
        {props.previewData ? (
          <PreviewPickerBody {...bodyProps} previewData={props.previewData} />
        ) : (
          <LivePickerBody {...bodyProps} />
        )}

        <div className="shrink-0 space-y-2.5 px-5 pt-3 pb-4">
          {props.footerTop}
          <Input
            {...props.noteAttrs}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder={common_optional_note_placeholder()}
            maxLength={500}
            aria-label={common_optional_note_aria()}
            disabled={props.submitting}
            className="h-9 rounded-xl text-sm"
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !isImeConfirming(event) && !submitDisabled) {
                event.preventDefault()
                handleSubmit()
              }
            }}
          />

          <DialogFooter className="flex-row items-center justify-between gap-2 p-0 sm:justify-between">
            <PickerTargetFooterSummary target={selectedTarget} />
            <div className="flex shrink-0 items-center gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => handleOpenChange(false)}
                disabled={props.submitting}
              >
                {common_action_cancel()}
              </Button>
              <Button
                type="button"
                {...props.submitAttrs}
                loading={props.submitting}
                loadingText={props.submittingLabel ?? auth_state_sending()}
                disabled={submitDisabled}
                onClick={handleSubmit}
                className="gap-1.5"
              >
                {props.submitIcon}
                <span>{props.submitLabel ?? community_shell_feedback_send()}</span>
              </Button>
            </div>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  )
}
