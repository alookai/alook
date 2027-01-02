"use client"

import { useState } from "react"
import { REGEXP_ONLY_DIGITS } from "input-otp"
import * as m from "#paraglide/messages"
import { ArrowUp, Globe, Monitor, RefreshCw, Shield, Smartphone } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp"
import { Spinner } from "@/components/ui/spinner"
import { useIsMobile } from "@/hooks/use-mobile"
import {
  inferTrustedDeviceKind,
  useRefocusOnError,
  type DeviceApprovalRequestPhase,
  type DeviceKind,
} from "@/hooks/community/use-owner-security-inventory"
import { cn } from "@/lib/utils"
import { PresenceStatus } from "../presence-status"

export function renderHighlightedEntity(
  template: string,
  entity: string,
  asStrong = false,
): React.ReactNode {
  const [before, after = ""] = template.split("\u0000")
  const highlight = asStrong
    ? <strong className="font-medium text-foreground">{entity}</strong>
    : <span className="font-medium text-foreground">{entity}</span>
  return <>{before}{highlight}{after}</>
}

export function formatMatchCode(code: string): string {
  const digits = code.replace(/\D/g, "").slice(0, 6)
  return digits.length === 6 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : code
}

const DEVICE_GLYPHS = {
  phone: Smartphone,
  computer: Monitor,
  browser: Globe,
} as const

const PANEL_SURFACE = "rounded-2xl bg-muted/45 p-3.5"
const GHOST_FOOTER_BTN_CLASS =
  "h-auto min-h-8 max-w-full px-1.5 py-1 text-xs leading-snug text-muted-foreground hover:text-foreground"
const OTP_GROUPS = [[0, 1, 2], [3, 4, 5]] as const

function SecurityCodeBox({
  code,
  tone,
}: {
  code: string
  tone: string
}) {
  const formatted = formatMatchCode(code)
  const isSixDigits = /^\d{3} \d{3}$/.test(formatted)
  const parts = isSixDigits ? formatted.split(" ") : [code.trim() || "···"]

  return (
    <div className={cn("flex flex-col items-center gap-2 text-center", tone)}>
      <div
        translate="no"
        aria-label={m.community_machines_approve_code_sr({ code: formatted })}
        className="inline-flex items-center gap-3.5 font-mono text-3xl font-semibold tabular-nums select-all"
      >
        {parts.map((part, index) => (
          <span key={index} className="tracking-widest">
            {part}
          </span>
        ))}
      </div>
    </div>
  )
}

export function DeviceRow({
  kind,
  icon,
  title,
  subtitle,
  badges,
  iconTone = "bg-background/85 text-foreground",
  bold = false,
  className,
  trailing,
  wrap = false,
}: {
  kind?: DeviceKind
  icon?: React.ReactNode
  title: React.ReactNode
  subtitle: React.ReactNode
  badges?: React.ReactNode
  iconTone?: string
  bold?: boolean
  className?: string
  trailing?: React.ReactNode
  wrap?: boolean
}) {
  const Icon = kind ? DEVICE_GLYPHS[kind] : null
  const align = wrap ? "items-start" : "items-center"

  return (
    <div className={cn("flex min-w-0 justify-between gap-3", align, className)}>
      <div className={cn("flex min-w-0 flex-1 gap-3", align)}>
        <div className={cn("grid size-9 shrink-0 place-items-center rounded-xl", iconTone)}>
          {icon ?? (Icon ? <Icon className="size-4.5" aria-hidden="true" /> : null)}
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span
              translate={wrap ? undefined : "no"}
              className={cn(
                "text-sm text-foreground",
                wrap ? "leading-snug" : "truncate",
                bold ? "font-semibold" : "font-medium",
              )}
            >
              {title}
            </span>
            {badges}
          </div>
          <div className="min-w-0 text-xs leading-relaxed text-muted-foreground">
            {subtitle}
          </div>
        </div>
      </div>
      {trailing}
    </div>
  )
}

/** Non-dismissible blocking verification modal for unverified devices on Trusted Devices accounts. */
export function DeviceApprovalRequestDialog({
  open,
  phase,
  deviceName,
  deviceKind,
  mainComputerName,
  codeError = null,
  failureReason = null,
  connecting = false,
  submittingCode = false,
  signingOut = false,
  switchingComputer = false,
  defaultConfirmingReplace = false,
  onRequestApproval,
  onSubmitCode,
  onRetry,
  onUpdateApp,
  onSignOut,
  onSwitchToThisComputer,
}: {
  open: boolean
  phase: DeviceApprovalRequestPhase
  deviceName: string
  deviceKind?: DeviceKind
  mainComputerName: string
  codeError?: string | null
  failureReason?: "too_many_attempts" | "expired" | null
  connecting?: boolean
  submittingCode?: boolean
  signingOut?: boolean
  switchingComputer?: boolean
  defaultConfirmingReplace?: boolean
  onRequestApproval?: () => void
  onSubmitCode?: (code: string) => void
  onRetry?: () => void
  onUpdateApp?: () => void
  onSignOut?: () => void
  onSwitchToThisComputer?: () => void
}) {
  const [confirmingReplace, setConfirmingReplace] = useState(defaultConfirmingReplace)
  const [prevOpen, setPrevOpen] = useState(open)
  const [codeValue, setCodeValue] = useState("")
  const codeResetKey = `${open}:${phase === "enter_code"}:${codeError ?? ""}`
  const [prevCodeResetKey, setPrevCodeResetKey] = useState(codeResetKey)
  const codeInputRef = useRefocusOnError<HTMLInputElement>(
    open && phase === "enter_code" && !submittingCode && Boolean(codeError),
  )
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (!open && confirmingReplace) setConfirmingReplace(false)
  }
  if (codeResetKey !== prevCodeResetKey) {
    setPrevCodeResetKey(codeResetKey)
    if ((!open || phase !== "enter_code" || Boolean(codeError)) && codeValue) setCodeValue("")
  }

  const handleCodeChange = (raw: string) => {
    const digits = raw.replace(/\D/g, "").slice(0, 6)
    setCodeValue(digits)
  }

  const handleCodeComplete = (raw: string) => {
    const digits = raw.replace(/\D/g, "").slice(0, 6)
    if (digits.length === 6 && !submittingCode) {
      onSubmitCode?.(digits)
    }
  }

  const confirmDeviceRow = (
    <DeviceRow
      className={PANEL_SURFACE}
      kind={deviceKind ?? inferTrustedDeviceKind(deviceName)}
      title={deviceName}
      subtitle={renderHighlightedEntity(
        m.community_machines_approve_confirm_subtitle({ computer: "\u0000" }),
        mainComputerName,
      )}
    />
  )
  const retryActionButton = (
    <Button
      type="button"
      className="w-full gap-1.5 sm:w-auto"
      disabled={connecting}
      loading={connecting}
      onClick={onRetry}
    >
      <RefreshCw className="size-3.5" aria-hidden="true" />
      <span>{m.common_action_try_again()}</span>
    </Button>
  )

  const phases = {
    confirm: {
      title: m.community_machines_approve_confirm_title(),
      description: m.community_machines_approve_confirm_desc(),
      body: confirmDeviceRow,
      action: (
        <Button
          type="button"
          className="w-full sm:w-auto"
          disabled={connecting}
          loading={connecting}
          onClick={onRequestApproval}
        >
          {m.community_machines_approve_action_ask()}
        </Button>
      ),
    },
    waiting: {
      title: m.community_machines_approve_waiting_title(),
      description: m.community_machines_approve_waiting_desc(),
      body: (
        <div className={cn("flex flex-col items-center gap-3 py-5 text-center", PANEL_SURFACE)}>
          <div role="status" className="inline-flex min-w-0 max-w-full items-center gap-2 text-xs">
            <Spinner size="sm" className="shrink-0" />
            <span className="min-w-0 wrap-break-word text-muted-foreground">
              {renderHighlightedEntity(
                m.community_machines_approve_waiting_status({ computer: "\u0000" }),
                mainComputerName,
                true,
              )}
            </span>
          </div>
        </div>
      ),
      action: null,
    },
    enter_code: {
      title: m.community_machines_approve_code_title(),
      description: renderHighlightedEntity(
        m.community_machines_approve_code_desc({ computer: "\u0000" }),
        mainComputerName,
      ),
      body: (
        <div className={cn(PANEL_SURFACE, "flex min-w-0 flex-col items-center gap-3 px-2.5 py-4 sm:px-4")}>
          <InputOTP
            ref={codeInputRef}
            maxLength={6}
            pattern={REGEXP_ONLY_DIGITS}
            pasteTransformer={(pasted) => pasted.replace(/\D/g, "")}
            pushPasswordManagerStrategy="none"
            inputMode="numeric"
            autoComplete="one-time-code"
            aria-label={m.community_machines_approve_code_input_aria()}
            aria-invalid={Boolean(codeError)}
            data-testid="device-verification-code-input"
            value={codeValue}
            disabled={submittingCode}
            autoFocus
            containerClassName="w-full justify-center gap-1.5 sm:gap-3"
            onChange={handleCodeChange}
            onComplete={handleCodeComplete}
          >
            {OTP_GROUPS.map((group) => (
              <InputOTPGroup key={group[0]}>
                {group.map((index) => (
                  <InputOTPSlot
                    key={index}
                    index={index}
                    aria-invalid={Boolean(codeError)}
                    className={cn(
                      "h-11 w-10 max-sm:w-[min(2.25rem,32px)]! max-sm:mx-px! bg-background",
                      "font-mono text-lg font-semibold tabular-nums sm:size-11",
                    )}
                  />
                ))}
              </InputOTPGroup>
            ))}
          </InputOTP>
          {codeError ? (
            <p role="alert" className="text-center text-xs font-medium text-destructive">
              {codeError}
            </p>
          ) : null}
        </div>
      ),
      action: (
        <Button
          type="button"
          className="w-full sm:w-auto"
          disabled={codeValue.length !== 6 || submittingCode}
          loading={submittingCode}
          loadingText={m.auth_state_verifying()}
          onClick={() => onSubmitCode?.(codeValue)}
        >
          {m.community_machines_approve_code_submit()}
        </Button>
      ),
    },
    code_failed: {
      title: failureReason === "expired"
        ? m.community_machines_approve_code_failed_title_expired()
        : m.community_machines_approve_code_failed_title_locked(),
      description: failureReason === "expired"
        ? m.community_machines_approve_code_failed_desc_expired()
        : m.community_machines_approve_code_failed_desc_locked(),
      body: confirmDeviceRow,
      action: retryActionButton,
    },
    desktop_offline: {
      title: m.community_machines_approve_offline_title(),
      description: m.community_machines_approve_offline_desc(),
      body: (
        <DeviceRow
          className={PANEL_SURFACE}
          iconTone="bg-background/85 text-muted-foreground"
          kind="computer"
          title={mainComputerName}
          subtitle={m.community_machines_trusted_badge_main()}
          badges={
            <PresenceStatus
              online={false}
              label={m.community_shell_daemon_update_status_offline()}
            />
          }
        />
      ),
      action: retryActionButton,
    },
    upgrade_needed: {
      title: m.community_machines_approve_upgrade_title(),
      description: renderHighlightedEntity(
        m.community_machines_approve_upgrade_desc({ computer: "\u0000" }),
        mainComputerName,
      ),
      body: (
        <DeviceRow
          className={PANEL_SURFACE}
          iconTone="bg-warning/18 text-warning"
          icon={<ArrowUp className="size-4" aria-hidden="true" />}
          title={deviceName}
          subtitle={m.community_machines_trusted_badge_this()}
        />
      ),
      action: (
        <Button type="button" className="w-full sm:w-auto" onClick={onUpdateApp}>
          {m.community_machines_approve_action_update()}
        </Button>
      ),
    },
  } as const

  const current = phases[phase]
  const canReplaceHere = Boolean(onSwitchToThisComputer)
  const trimmedMain = mainComputerName.trim()
  const hasNamedMain = trimmedMain.length > 0
    && trimmedMain !== m.community_machines_device_default_computer()
  const replaceDesc = hasNamedMain
    ? renderHighlightedEntity(
      m.community_machines_trusted_switch_desc({ computer: "\u0000" }),
      trimmedMain,
    )
    : m.community_machines_approve_replace_desc_generic()

  return (
    <Dialog
      open={open}
      modal
      swipeEnabled={false}
      disablePointerDismissal
      onOpenChange={(_next, details) => {
        details?.cancel?.()
      }}
    >
      <DialogContent
        showCloseButton={false}
        data-testid="device-verification-blocking-dialog"
        className="sm:max-w-sm"
        onKeyDown={(event) => {
          if (event.key === "Escape") event.preventDefault()
        }}
      >
        {confirmingReplace ? (
          <>
            <DialogHeader>
              <DialogTitle>
                {canReplaceHere
                  ? m.community_machines_approve_replace_title()
                  : m.community_machines_trusted_switch_title()}
              </DialogTitle>
              <DialogDescription>
                {canReplaceHere ? replaceDesc : m.community_machines_approve_replace_web_desc()}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter className="flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
              <Button
                type="button"
                variant="outline"
                disabled={switchingComputer}
                onClick={() => setConfirmingReplace(false)}
              >
                {m.common_action_back()}
              </Button>
              {canReplaceHere ? (
                <Button
                  type="button"
                  variant="destructive"
                  loading={switchingComputer}
                  loadingText={m.community_machines_trusted_switch_busy()}
                  onClick={onSwitchToThisComputer}
                >
                  {m.community_machines_trusted_switch_action()}
                </Button>
              ) : null}
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{current.title}</DialogTitle>
              <DialogDescription>{current.description}</DialogDescription>
            </DialogHeader>
            {current.body}
            <DialogFooter className="min-w-0 flex-col gap-2 pt-2 sm:flex-col sm:items-stretch">
              {current.action ? <div className="flex justify-end">{current.action}</div> : null}
              <div className="flex min-w-0 items-center justify-between gap-2 pt-1">
                {onSignOut ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={signingOut || switchingComputer}
                    className={cn(GHOST_FOOTER_BTN_CLASS, "shrink-0 whitespace-nowrap text-left")}
                    onClick={onSignOut}
                  >
                    {m.community_machines_approve_sign_out()}
                  </Button>
                ) : <span />}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={signingOut || switchingComputer}
                  className={cn(GHOST_FOOTER_BTN_CLASS, "min-w-0 shrink whitespace-normal text-right")}
                  onClick={() => setConfirmingReplace(true)}
                >
                  {m.community_machines_approve_lost_link()}
                </Button>
              </div>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

/** Main Computer dialog displaying the 6-digit verification code after OS-native Allow. */
export function DesktopApprovalPrompt({
  open,
  deviceLabel,
  code,
  onCancel,
}: {
  open: boolean
  deviceLabel: string
  code: string
  onCancel?: () => void
}) {
  const isMobile = useIsMobile()
  return (
    <Dialog
      open={open}
      modal={isMobile || "trap-focus"}
      swipeEnabled={false}
      disablePointerDismissal
      onOpenChange={(_next, details) => {
        details?.cancel?.()
      }}
    >
      <DialogContent
        showCloseButton={false}
        data-testid="desktop-approval-prompt-dialog"
        className="sm:max-w-sm"
      >
        <DialogHeader>
          <DialogTitle>{m.auth_otp_aria()}</DialogTitle>
          <DialogDescription>
            {renderHighlightedEntity(
              m.community_machines_approve_desktop_code_desc({ device: "\u0000" }),
              deviceLabel,
            )}
          </DialogDescription>
        </DialogHeader>
        <SecurityCodeBox tone="rounded-2xl bg-muted/50 px-5 py-6" code={code} />
        <DialogFooter className="pt-2">
          <Button type="button" variant="outline" onClick={onCancel}>
            {m.common_action_cancel()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function DeviceProtectionHelpDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const isMobile = useIsMobile()
  return (
    <Dialog open={open} onOpenChange={onOpenChange} modal={isMobile || "trap-focus"}>
      <DialogContent data-testid="device-protection-help-dialog" className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{m.community_machines_protection_help_title()}</DialogTitle>
          <DialogDescription>{m.community_machines_protection_help_desc()}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <DeviceRow
            wrap
            className="rounded-2xl bg-muted/40 p-3.5"
            iconTone="bg-status-online/14 text-approval-pass dark:text-status-online"
            icon={<Shield className="size-4.5" aria-hidden="true" />}
            title={m.community_machines_protection_act1_title()}
            subtitle={m.community_machines_protection_act1_body()}
          />
          <DeviceRow
            wrap
            className="rounded-2xl bg-muted/40 p-3.5"
            icon={<Smartphone className="size-4.5" aria-hidden="true" />}
            title={m.community_machines_protection_act2_title()}
            subtitle={m.community_machines_protection_act2_body()}
          />
        </div>
        <DialogFooter>
          <Button type="button" onClick={() => onOpenChange(false)}>
            {m.community_billing_upgrade_got_it()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
