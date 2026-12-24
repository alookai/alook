"use client"

import type { ReactNode } from "react"
import { ExternalLink, RefreshCw, RotateCcw } from "@/components/icons/lucide"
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
      <span>Granted</span>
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
      <div className="flex min-w-0 flex-1 flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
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
            <span>{opening ? "Opening…" : "Open System Settings"}</span>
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
  const targetAppName = status?.helperBundled === false ? "Alook" : "Alook Computer Use"
  const resetDialogDescription =
    `Clears saved macOS permissions for ${targetAppName} so you can grant them fresh`
    + " in System Settings. Helpful if macOS stopped recognizing permissions after an app update."

  const step1State: StepNumberState = axGranted ? "done" : "active"
  const step2State: StepNumberState = scGranted ? "done" : axGranted ? "active" : "pending"
  const step3State: StepNumberState = allGranted ? "done" : "pending"

  const returnHint: ReactNode = allGranted
    ? "Both macOS permissions are active. Your assistant can interact with desktop apps when you ask."
    : (
      <>
        Turn on <span className="font-medium text-foreground">{targetAppName}</span> in System Settings,
        then switch back here — status updates automatically.
      </>
    )

  return (
    <>
      <ConfirmDialog
        alert
        open={resetOpen}
        onOpenChange={(open) => { if (!open && !resetting) setResetOpen(false) }}
        title="Reset Computer Use permissions?"
        description={resetDialogDescription}
        cancelLabel="Cancel"
        confirmLabel="Reset permissions"
        loadingLabel="Resetting…"
        confirmVariant="destructive"
        loading={resetting}
        showLoadingSpinner
        onConfirm={() => { void confirmReset() }}
      />

      <div className="flex w-full flex-col gap-5">
        <p className="text-sm leading-6 text-muted-foreground">
          Allow your assistant to see and interact with desktop apps on this Mac. Permissions stay local to this computer and can be changed in System Settings at any time.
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
          <ol aria-label="Computer Use setup steps" className="space-y-5">
            <PermissionStepRow
              step={1}
              state={step1State}
              title="Allow Accessibility"
              description={(
                <>
                  Turn on <span className="font-medium text-foreground">{targetAppName}</span> so your
                  assistant can read window structure, click buttons, and type when you ask.
                </>
              )}
              hint={showAxResetHint && !axGranted ? (
                <p
                  role="status"
                  className={
                    "mt-1.5 rounded-md border border-warning/35 bg-warning/10 px-2.5 py-1.5 "
                    + "text-xs leading-5 text-foreground/90"
                  }
                >
                  Already turned on in System Settings? Click{" "}
                  <span className="font-medium text-foreground">Reset permissions</span> below to clear
                  an old macOS entry, then turn it on again.
                </p>
              ) : null}
              granted={axGranted}
              opening={openingKey === "accessibility"}
              disabled={resetting || openingKey !== null}
              onOpenSettings={() => { void openSystemSettings("accessibility") }}
            />
            <PermissionStepRow
              step={2}
              state={step2State}
              title="Allow Screen Recording"
              description={(
                <>
                  Turn on <span className="font-medium text-foreground">{targetAppName}</span> so your
                  assistant can capture window screenshots to see what is on screen.
                </>
              )}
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
                  {allGranted ? "Ready to use" : "Return to Alook"}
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

        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/40 pt-4">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="-ml-2 gap-1.5 text-muted-foreground hover:text-foreground"
            disabled={refreshing || resetting}
            onClick={() => { void refresh() }}
          >
            <RefreshCw
              className={cn("size-3.5", refreshing && "animate-spin motion-reduce:animate-none")}
              aria-hidden="true"
            />
            <span>{refreshing ? "Checking…" : "Refresh status"}</span>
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
            <span>Reset permissions</span>
          </Button>
        </div>
      </div>
    </>
  )
}
