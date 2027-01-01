"use client"

import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_state_opening } from "#paraglide/messages/common_state_opening"
import {
  community_settings_computer_use_ax_reset_hint_prefix,
} from "#paraglide/messages/community_settings_computer_use_ax_reset_hint_prefix"
import {
  community_settings_computer_use_ax_reset_hint_suffix,
} from "#paraglide/messages/community_settings_computer_use_ax_reset_hint_suffix"
import { community_settings_computer_use_accessibility_desc } from "#paraglide/messages/community_settings_computer_use_accessibility_desc"
import { community_settings_computer_use_allow_accessibility } from "#paraglide/messages/community_settings_computer_use_allow_accessibility"
import { community_settings_computer_use_allow_screen_recording } from "#paraglide/messages/community_settings_computer_use_allow_screen_recording"
import { community_settings_computer_use_checking } from "#paraglide/messages/community_settings_computer_use_checking"
import { community_settings_computer_use_granted } from "#paraglide/messages/community_settings_computer_use_granted"
import {
  community_settings_computer_use_helper_app,
} from "#paraglide/messages/community_settings_computer_use_helper_app"
import { community_settings_computer_use_intro } from "#paraglide/messages/community_settings_computer_use_intro"
import { community_settings_computer_use_open_settings } from "#paraglide/messages/community_settings_computer_use_open_settings"
import { community_settings_computer_use_ready_desc } from "#paraglide/messages/community_settings_computer_use_ready_desc"
import { community_settings_computer_use_ready_title } from "#paraglide/messages/community_settings_computer_use_ready_title"
import { community_settings_computer_use_refresh } from "#paraglide/messages/community_settings_computer_use_refresh"
import {
  community_settings_computer_use_reset_desc,
} from "#paraglide/messages/community_settings_computer_use_reset_desc"
import { community_settings_computer_use_reset_label } from "#paraglide/messages/community_settings_computer_use_reset_label"
import { community_settings_computer_use_reset_title } from "#paraglide/messages/community_settings_computer_use_reset_title"
import { community_settings_computer_use_resetting } from "#paraglide/messages/community_settings_computer_use_resetting"
import { community_settings_computer_use_return_desc } from "#paraglide/messages/community_settings_computer_use_return_desc"
import { community_settings_computer_use_return_title } from "#paraglide/messages/community_settings_computer_use_return_title"
import { community_settings_computer_use_screen_desc } from "#paraglide/messages/community_settings_computer_use_screen_desc"
import { community_settings_computer_use_steps_aria } from "#paraglide/messages/community_settings_computer_use_steps_aria"
import type { ReactNode } from "react"
import { ExternalLink, RefreshCw, RotateCcw } from "@/components/icons/lucide"
import { Alert } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { StepNumber, type StepNumberState } from "@/components/ui/step-number"
import { useComputerPermissions } from "@/hooks/community/use-computer-permissions"
import type {
  ComputerPermissionsController,
  ComputerPermissionsStatus,
} from "@/lib/computer-permissions"
import { cn } from "@/lib/utils"

function GrantedTag() {
  return (
    <Badge
      variant="outline"
      className="gap-1.5 border-status-online/25 bg-status-online/10 font-medium text-status-online"
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-status-online" />
      <span>{community_settings_computer_use_granted()}</span>
    </Badge>
  )
}

function PermissionStepRow({
  step,
  state,
  title,
  description,
  hint,
  granted,
  opening,
  disabled,
  onOpenSettings,
}: {
  step: number
  state: StepNumberState
  title: string
  description: ReactNode
  hint?: ReactNode
  granted: boolean
  opening: boolean
  disabled: boolean
  onOpenSettings: () => void
}) {
  return (
    <li className="flex items-start gap-3">
      <div className="pt-0.5">
        <StepNumber step={step} state={state} showCheckWhenDone />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2.5 @md:flex-row @md:items-start @md:justify-between @md:gap-4">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-medium leading-6 text-foreground">{title}</h2>
            {granted ? <GrantedTag /> : null}
          </div>
          <p className="text-xs leading-5 text-muted-foreground">{description}</p>
          {hint}
        </div>
        {!granted ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-fit shrink-0 gap-1.5"
            disabled={opening || disabled}
            onClick={onOpenSettings}
          >
            <span>{opening ? common_state_opening() : community_settings_computer_use_open_settings()}</span>
            <ExternalLink className="size-3.5 text-muted-foreground" aria-hidden="true" />
          </Button>
        ) : null}
      </div>
    </li>
  )
}

export function ComputerUsePermissions({
  controller,
  initialStatus,
  initialResetDialogOpen = false,
}: {
  controller?: ComputerPermissionsController
  initialStatus?: ComputerPermissionsStatus
  initialResetDialogOpen?: boolean
}) {
  const {
    status,
    loading,
    refreshing,
    openingKey,
    resetOpen,
    setResetOpen,
    resetting,
    error,
    notice,
    showAxResetHint,
    refresh,
    openSystemSettings,
    confirmReset,
  } = useComputerPermissions({ controller, initialStatus, initialResetDialogOpen })

  const axGranted = status?.accessibility === "granted"
  const scGranted = status?.screenRecording === "granted"
  const allGranted = axGranted && scGranted
  const targetAppName = status?.helperBundled === false
    ? "Alook"
    : community_settings_computer_use_helper_app()
  const resetDialogDescription = community_settings_computer_use_reset_desc({ app: targetAppName })

  const step1State: StepNumberState = axGranted ? "done" : "active"
  const step2State: StepNumberState = scGranted ? "done" : axGranted ? "active" : "pending"
  const step3State: StepNumberState = allGranted ? "done" : "pending"

  const returnHint: ReactNode = allGranted
    ? community_settings_computer_use_ready_desc()
    : (() => {
        const [before, after = ""] = community_settings_computer_use_return_desc({ appName: "\u0000" }).split("\u0000")
        return (
          <>
            {before}
            <span className="font-medium text-foreground">{targetAppName}</span>
            {after}
          </>
        )
      })()

  return (
    <>
      <ConfirmDialog
        alert
        open={resetOpen}
        onOpenChange={(open) => { if (!open && !resetting) setResetOpen(false) }}
        title={community_settings_computer_use_reset_title()}
        description={resetDialogDescription}
        cancelLabel={common_action_cancel()}
        confirmLabel={community_settings_computer_use_reset_label()}
        loadingLabel={community_settings_computer_use_resetting()}
        confirmVariant="destructive"
        loading={resetting}
        showLoadingSpinner
        onConfirm={() => { void confirmReset() }}
      />

      <div className="@container flex w-full flex-col gap-5">
        <p className="text-sm leading-6 text-muted-foreground">
          {community_settings_computer_use_intro()}
        </p>

        {loading && !status ? (
          <div className="space-y-4">
            {[0, 1, 2].map((idx) => (
              <div key={idx} className="flex items-start gap-3">
                <Skeleton className="mt-0.5 size-6 rounded-full" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-4 w-40" />
                  <Skeleton className="h-3.5 w-72 max-w-full" />
                </div>
              </div>
            ))}
          </div>
        ) : (
          <ol aria-label={community_settings_computer_use_steps_aria()} className="space-y-5">
            <PermissionStepRow
              step={1}
              state={step1State}
              title={community_settings_computer_use_allow_accessibility()}
              description={(() => {
                const [before, after = ""] = community_settings_computer_use_accessibility_desc({
                  appName: "\u0000",
                }).split("\u0000")
                return (
                  <>
                    {before}
                    <span className="font-medium text-foreground">{targetAppName}</span>
                    {after}
                  </>
                )
              })()}
              hint={showAxResetHint && !axGranted ? (
                <Alert variant="warning" compact className="mt-1.5">
                  {community_settings_computer_use_ax_reset_hint_prefix()}{" "}
                  <span className="font-medium text-foreground">
                    {community_settings_computer_use_reset_label()}
                  </span>{" "}
                  {community_settings_computer_use_ax_reset_hint_suffix()}
                </Alert>
              ) : null}
              granted={axGranted}
              opening={openingKey === "accessibility"}
              disabled={resetting || openingKey !== null}
              onOpenSettings={() => { void openSystemSettings("accessibility") }}
            />
            <PermissionStepRow
              step={2}
              state={step2State}
              title={community_settings_computer_use_allow_screen_recording()}
              description={(() => {
                const [before, after = ""] = community_settings_computer_use_screen_desc({
                  appName: "\u0000",
                }).split("\u0000")
                return (
                  <>
                    {before}
                    <span className="font-medium text-foreground">{targetAppName}</span>
                    {after}
                  </>
                )
              })()}
              granted={scGranted}
              opening={openingKey === "screen_recording"}
              disabled={resetting || openingKey !== null}
              onOpenSettings={() => { void openSystemSettings("screen_recording") }}
            />
            <li className="flex items-start gap-3">
              <div className="pt-0.5">
                <StepNumber step={3} state={step3State} showCheckWhenDone />
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <h2 className="text-sm font-medium leading-6 text-foreground">
                  {allGranted
                    ? community_settings_computer_use_ready_title()
                    : community_settings_computer_use_return_title()}
                </h2>
                <p className="text-xs leading-5 text-muted-foreground">{returnHint}</p>
              </div>
            </li>
          </ol>
        )}

        {notice ? (
          <p role="status" className="text-xs leading-5 text-muted-foreground">
            {notice}
          </p>
        ) : null}

        {error ? <Alert variant="error" compact>{error}</Alert> : null}

        <div className="flex flex-col items-start gap-2 pt-2 @md:flex-row @md:items-center @md:justify-between @md:gap-3">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="gap-1.5 text-muted-foreground hover:text-foreground"
            disabled={refreshing || resetting}
            onClick={() => { void refresh() }}
          >
            <RefreshCw
              className={cn("size-3.5", refreshing && "animate-spin motion-reduce:animate-none")}
              aria-hidden="true"
            />
            <span>
              {refreshing
                ? community_settings_computer_use_checking()
                : community_settings_computer_use_refresh()}
            </span>
          </Button>

          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="gap-1.5 text-muted-foreground hover:text-destructive"
            disabled={loading || resetting || openingKey !== null}
            onClick={() => setResetOpen(true)}
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            <span>{community_settings_computer_use_reset_label()}</span>
          </Button>
        </div>
      </div>
    </>
  )
}
