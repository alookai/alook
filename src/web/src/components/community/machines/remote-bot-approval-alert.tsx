"use client"

import * as m from "#paraglide/messages"
import { assertNever } from "@alook/shared"
import { Check, Copy, RefreshCw, ShieldAlert, TerminalIcon } from "@/components/icons/lucide"
import { Alert } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  formatApprovalCountdown,
  type RemoteBotApprovalErrorKind,
  type RemoteBotApprovalState,
} from "@/hooks/community/use-remote-bot-approval"

function errorKindMessage(kind: RemoteBotApprovalErrorKind): string {
  switch (kind) {
    case "machine_unsupported":
      return m.community_machines_bot_approve_err_unsupported()
    case "machine_offline":
      return m.community_machines_bot_approve_err_offline()
    case "too_many_attempts":
      return m.community_machines_bot_approve_err_wrong_code()
    case "expired":
      return m.community_machines_bot_approve_err_expired()
    case "generic":
      return m.community_machines_bot_approve_err_generic()
    default:
      return assertNever(kind)
  }
}

function renderCommandTokens(command: string) {
  const tokens = command.split(" ")
  return tokens.map((token, index) => (
    <span key={`${index}:${token}`}>
      <span className="inline-block max-w-full wrap-anywhere">{token}</span>
      {index < tokens.length - 1 ? <span>{" "}</span> : null}
    </span>
  ))
}

function renderRunCommandHeading(machineLabel: string) {
  const [before, after = ""] = m.community_machines_bot_approve_run_title({ computer: "\u0000" }).split("\u0000")
  return (
    <span className="min-w-0 wrap-break-word text-xs font-medium leading-snug text-foreground/85">
      {before}
      <strong translate="no" className="font-semibold text-foreground">{machineLabel}</strong>
      {after}
    </span>
  )
}

export function RemoteBotApprovalAlert({
  machineLabel,
  state,
  remainingMs,
  copiedCommand,
  onStart,
  onCancel,
  onCopy,
}: {
  machineLabel: string
  state: RemoteBotApprovalState
  remainingMs: number
  copiedCommand: boolean
  onStart: () => void
  onCancel: () => void
  onCopy: (command: string) => void
}) {
  if (state.phase === "waiting") {
    const countdown = formatApprovalCountdown(remainingMs)
    return (
      <Alert
        variant="warning"
        compact
        icon={false}
        data-remote-bot-approval="waiting"
        className="flex-col items-stretch"
      >
        <span className="flex w-full min-w-0 flex-col gap-2.5">
          <span className="flex min-w-0 items-start justify-between gap-2">
            <span className="flex min-w-0 items-start gap-2">
              <TerminalIcon className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
              {renderRunCommandHeading(machineLabel)}
            </span>
            <span
              role="timer"
              aria-live="off"
              aria-label={m.community_machines_bot_approve_countdown_aria({ time: countdown })}
              className="shrink-0 font-mono text-xs font-medium tabular-nums text-muted-foreground"
            >
              {countdown}
            </span>
          </span>
          <span className="block min-w-0 rounded-md bg-background/85 px-2.5 py-2 dark:bg-background/50">
            <code translate="no" className="block font-mono text-xs leading-relaxed text-foreground select-all">
              {renderCommandTokens(state.command)}
            </code>
          </span>
          {state.wrongCode ? (
            <span role="alert" className="block text-xs font-medium leading-snug text-destructive">
              {m.community_machines_bot_approve_err_wrong_code()}
            </span>
          ) : null}
          <span className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-xs text-muted-foreground hover:text-foreground"
              onClick={onCancel}
            >
              <span>{m.common_action_cancel()}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="gap-1.5 text-xs"
              onClick={() => onCopy(state.command)}
            >
              {copiedCommand ? <Check className="size-3" aria-hidden /> : <Copy className="size-3" aria-hidden />}
              <span>{copiedCommand ? m.common_state_copied() : m.common_action_copy()}</span>
            </Button>
          </span>
        </span>
      </Alert>
    )
  }

  if (state.phase === "error") {
    return (
      <Alert
        variant="warning"
        compact
        role="alert"
        data-remote-bot-approval="error"
        data-error-kind={state.kind}
        className="flex-col items-stretch sm:flex-row sm:items-center"
        icon={<ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />}
        title={m.community_machines_bot_approve_title()}
        action={(
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-full shrink-0 gap-1.5 text-xs sm:w-auto"
            onClick={onStart}
          >
            <RefreshCw className="size-3" aria-hidden="true" />
            <span>{m.common_action_try_again()}</span>
          </Button>
        )}
      >
        {errorKindMessage(state.kind)}
      </Alert>
    )
  }

  return (
    <Alert
      variant="warning"
      compact
      data-remote-bot-approval={state.phase}
      className="flex-col items-stretch sm:flex-row sm:items-center"
      icon={<ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />}
      title={m.community_machines_bot_approve_title()}
      action={(
        <Button
          type="button"
          variant="outline"
          size="sm"
          loading={state.phase === "starting"}
          loadingText={m.auth_mobile_action_approve()}
          className="w-full shrink-0 gap-1.5 text-xs sm:w-auto"
          onClick={onStart}
        >
          <span>{m.auth_mobile_action_approve()}</span>
        </Button>
      )}
    >
      {m.community_machines_bot_approve_desc()}
    </Alert>
  )
}
