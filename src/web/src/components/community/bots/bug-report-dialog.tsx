"use client"

import * as m from "#paraglide/messages"
import { common_action_copy } from "#paraglide/messages/common_action_copy"
import { common_state_copied } from "#paraglide/messages/common_state_copied"
import {
  community_bots_bug_report_privacy_note,
} from "#paraglide/messages/community_bots_bug_report_privacy_note"
import { community_bots_report_copy_aria } from "#paraglide/messages/community_bots_report_copy_aria"
import { community_bots_report_copy_failed } from "#paraglide/messages/community_bots_report_copy_failed"
import { community_bots_report_id_label } from "#paraglide/messages/community_bots_report_id_label"
import { community_bots_report_logs_note } from "#paraglide/messages/community_bots_report_logs_note"
import { community_bots_report_retention_note } from "#paraglide/messages/community_bots_report_retention_note"
import { community_bots_report_title } from "#paraglide/messages/community_bots_report_title"
import { community_bots_tasks_close_tooltip } from "#paraglide/messages/community_bots_tasks_close_tooltip"
import { useAtom, useCreateAtom } from "@tanstack/react-store";

import { Check } from "@/components/icons/lucide"
import { Alert } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  bugReportErrorMessage,
  type BugReportPhase,
  type BugReportUiErrorCode,
  useBotBugReport,
} from "@/hooks/community/use-bot-bug-report"
import { tid } from "@/lib/community/testids"
import { copyTextToClipboard } from "@/lib/clipboard"

type BugIdentity = { id: string; name: string }

type DialogViewProps = {
  bot: BugIdentity
  open: boolean
  phase: BugReportPhase
  isSubmitting: boolean
  reportId: string | null
  errorCode: BugReportUiErrorCode | null
  onConfirm: () => void | Promise<void>
  onOpenChange: (open: boolean) => void
}

type BugReportDialogProps =
  | (Pick<DialogViewProps, "bot" | "open" | "onOpenChange"> & { phase?: never })
  | DialogViewProps

function statusTitle(phase: BugReportPhase, errorCode: BugReportUiErrorCode | null): string {
  if (phase === "failed" && errorCode === "rate_limited") {
    return m.community_bots_bug_report_status_rate_limited()
  }
  if (phase === "collecting") return m.community_bots_bug_report_status_collecting()
  if (phase === "uploaded") return m.community_bots_bug_report_status_uploaded()
  if (phase === "timeout") return m.community_bots_bug_report_status_timeout()
  return m.community_bots_bug_report_status_failed()
}

function ReportIdCopy({ reportId }: { reportId: string }) {
  const [copyStatus, setCopyStatus] = useAtom(useCreateAtom<"idle" | "copied" | "failed">("idle"))

  const copy = async () => {
    try {
      await copyTextToClipboard(reportId)
      setCopyStatus("copied")
    } catch {
      setCopyStatus("failed")
    }
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <span className="text-xs font-medium text-foreground">
        {community_bots_report_id_label()}
      </span>
      <code className="font-mono text-xs text-muted-foreground">{reportId}</code>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-7 px-2 text-xs"
        aria-label={community_bots_report_copy_aria()}
        onClick={() => void copy()}
      >
        {copyStatus === "copied" ? <Check className="size-3" aria-hidden="true" /> : null}
        <span>{copyStatus === "copied" ? common_state_copied() : common_action_copy()}</span>
      </Button>
      {copyStatus === "failed" && (
        <span className="text-xs text-muted-foreground">
          {community_bots_report_copy_failed()}
        </span>
      )}
    </div>
  )
}

function BugReportDialogView(props: DialogViewProps) {
  const status = props.phase !== "confirm" && props.phase !== "submitting"
  const submitLabel = props.phase === "failed" || props.phase === "timeout"
    ? m.common_action_try_again()
    : props.isSubmitting
      ? m.community_bots_bug_report_submitting()
      : m.community_bots_bug_report_send()
  const showSubmit = props.phase !== "collecting"
    && props.phase !== "uploaded"
    && !(props.phase === "failed" && props.errorCode === "rate_limited")

  return (
    <AlertDialog open={props.open} onOpenChange={props.onOpenChange}>
      <AlertDialogContent data-testid={tid.botReportProblemDialog}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {community_bots_report_title({ botName: props.bot.name })}
          </AlertDialogTitle>
          <AlertDialogDescription className="space-y-3 text-left">
            <span className="block">
              {community_bots_report_logs_note()}
            </span>
            <span className="block">
              {community_bots_bug_report_privacy_note({ botName: props.bot.name })}
            </span>
            <span className="block">{community_bots_report_retention_note()}</span>
          </AlertDialogDescription>
        </AlertDialogHeader>

        {status && (
          <Alert
            variant={props.phase === "failed" || props.phase === "timeout" ? "error" : "default"}
            data-testid={tid.botReportProblemStatus}
            title={statusTitle(props.phase, props.errorCode)}
          >
            {props.phase === "failed" && (
              <span className="block text-muted-foreground">
                {bugReportErrorMessage(props.errorCode)}
              </span>
            )}
            {props.reportId && (
              <ReportIdCopy key={props.reportId} reportId={props.reportId} />
            )}
          </Alert>
        )}

        <AlertDialogFooter>
          <AlertDialogCancel>{community_bots_tasks_close_tooltip()}</AlertDialogCancel>
          {showSubmit && (
            <Button
              data-testid={tid.botReportProblemSubmit}
              disabled={props.isSubmitting}
              onClick={() => void props.onConfirm()}
            >
              {submitLabel}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function ConnectedBugReportDialog({
  bot,
  open,
  onOpenChange,
}: Pick<DialogViewProps, "bot" | "open" | "onOpenChange">) {
  const { state, confirm } = useBotBugReport({ agentId: bot.id, open })
  return (
    <BugReportDialogView
      bot={bot}
      open={open}
      phase={state.phase}
      isSubmitting={state.phase === "submitting"}
      reportId={state.reportId}
      errorCode={state.errorCode}
      onConfirm={confirm}
      onOpenChange={onOpenChange}
    />
  )
}

export function BugReportDialog(props: BugReportDialogProps) {
  if (props.phase !== undefined) return <BugReportDialogView {...props} />
  return <ConnectedBugReportDialog {...props} />
}
