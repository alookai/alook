"use client"

import { auth_action_signing_in } from "#paraglide/messages/auth_action_signing_in"
import { auth_state_verifying } from "#paraglide/messages/auth_state_verifying"
import { community_machines_accounts_auto_switch } from "#paraglide/messages/community_machines_accounts_auto_switch"
import {
  community_machines_accounts_auto_switch_limit,
} from "#paraglide/messages/community_machines_accounts_auto_switch_limit"
import {
  community_machines_accounts_auto_switch_limit_desc,
} from "#paraglide/messages/community_machines_accounts_auto_switch_limit_desc"
import {
  community_machines_accounts_auto_switch_low_desc,
} from "#paraglide/messages/community_machines_accounts_auto_switch_low_desc"
import {
  community_machines_accounts_browser_code_hint,
} from "#paraglide/messages/community_machines_accounts_browser_code_hint"
import {
  community_machines_accounts_completing_sign_in,
} from "#paraglide/messages/community_machines_accounts_completing_sign_in"
import {
  community_machines_accounts_dialog_limit_desc,
} from "#paraglide/messages/community_machines_accounts_dialog_limit_desc"
import {
  community_machines_accounts_dialog_low_desc,
} from "#paraglide/messages/community_machines_accounts_dialog_low_desc"
import {
  community_machines_accounts_finish_in_browser,
} from "#paraglide/messages/community_machines_accounts_finish_in_browser"
import {
  community_machines_accounts_needs_attention,
} from "#paraglide/messages/community_machines_accounts_needs_attention"
import {
  community_machines_accounts_opencode_key_hint,
} from "#paraglide/messages/community_machines_accounts_opencode_key_hint"
import {
  community_machines_accounts_opencode_key_placeholder,
} from "#paraglide/messages/community_machines_accounts_opencode_key_placeholder"
import {
  community_machines_accounts_paste_signin_code,
} from "#paraglide/messages/community_machines_accounts_paste_signin_code"
import {
  community_machines_accounts_paste_verification_code,
} from "#paraglide/messages/community_machines_accounts_paste_verification_code"
import { community_machines_accounts_submit } from "#paraglide/messages/community_machines_accounts_submit"
import {
  community_machines_accounts_threshold_aria,
} from "#paraglide/messages/community_machines_accounts_threshold_aria"
import {
  community_machines_accounts_verifying_sign_in,
} from "#paraglide/messages/community_machines_accounts_verifying_sign_in"
import {
  community_machines_accounts_waiting_sign_in,
} from "#paraglide/messages/community_machines_accounts_waiting_sign_in"
import { community_settings_server_theme_default } from "#paraglide/messages/community_settings_server_theme_default"
import { community_social_more_actions_for } from "#paraglide/messages/community_social_more_actions_for"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_action_remove } from "#paraglide/messages/common_action_remove"
import { common_state_copied } from "#paraglide/messages/common_state_copied"
import { community_bots_quota_percent_left } from "#paraglide/messages/community_bots_quota_percent_left"
import { community_machines_accounts_badge_active } from "#paraglide/messages/community_machines_accounts_badge_active"
import { community_bots_tasks_close_tooltip } from "#paraglide/messages/community_bots_tasks_close_tooltip"
import {
  community_machines_accounts_actions_label,
} from "#paraglide/messages/community_machines_accounts_actions_label"
import { community_machines_accounts_add } from "#paraglide/messages/community_machines_accounts_add"
import {
  community_machines_accounts_below_percent,
} from "#paraglide/messages/community_machines_accounts_below_percent"
import {
  community_machines_accounts_cancel_rename,
} from "#paraglide/messages/community_machines_accounts_cancel_rename"
import { community_machines_accounts_code_copied } from "#paraglide/messages/community_machines_accounts_code_copied"
import { community_machines_accounts_code_label } from "#paraglide/messages/community_machines_accounts_code_label"
import { community_machines_accounts_copy_code } from "#paraglide/messages/community_machines_accounts_copy_code"
import { community_machines_accounts_copy_link } from "#paraglide/messages/community_machines_accounts_copy_link"
import {
  community_machines_accounts_dialog_title,
} from "#paraglide/messages/community_machines_accounts_dialog_title"
import { community_machines_accounts_heading } from "#paraglide/messages/community_machines_accounts_heading"
import {
  community_machines_accounts_limit_reached,
} from "#paraglide/messages/community_machines_accounts_limit_reached"
import { community_machines_accounts_link_copied } from "#paraglide/messages/community_machines_accounts_link_copied"
import { community_machines_accounts_move_down } from "#paraglide/messages/community_machines_accounts_move_down"
import { community_machines_accounts_move_up } from "#paraglide/messages/community_machines_accounts_move_up"
import { community_machines_accounts_name_aria } from "#paraglide/messages/community_machines_accounts_name_aria"
import {
  community_machines_accounts_open_sign_in,
} from "#paraglide/messages/community_machines_accounts_open_sign_in"
import {
  community_machines_accounts_priority_order,
} from "#paraglide/messages/community_machines_accounts_priority_order"
import {
  community_machines_accounts_quota_unavailable,
} from "#paraglide/messages/community_machines_accounts_quota_unavailable"
import {
  community_machines_accounts_refresh_quotas,
} from "#paraglide/messages/community_machines_accounts_refresh_quotas"
import { community_machines_accounts_rename } from "#paraglide/messages/community_machines_accounts_rename"
import { community_machines_accounts_save_name } from "#paraglide/messages/community_machines_accounts_save_name"
import {
  community_machines_accounts_sign_in_again,
} from "#paraglide/messages/community_machines_accounts_sign_in_again"
import { community_machines_accounts_signed_out } from "#paraglide/messages/community_machines_accounts_signed_out"
import {
  community_machines_accounts_signin_failed,
} from "#paraglide/messages/community_machines_accounts_signin_failed"
import { community_messages_copy_failed } from "#paraglide/messages/community_messages_copy_failed"
import {
  community_machines_accounts_stored_locally,
} from "#paraglide/messages/community_machines_accounts_stored_locally"
import {
  community_machines_accounts_switch_threshold,
} from "#paraglide/messages/community_machines_accounts_switch_threshold"
import {
  community_machines_accounts_switching_soon,
} from "#paraglide/messages/community_machines_accounts_switching_soon"
import {
  community_shell_daemon_update_status_ready,
} from "#paraglide/messages/community_shell_daemon_update_status_ready"
import { community_machines_accounts_agents_aria } from "#paraglide/messages/community_machines_accounts_agents_aria"
import {
  community_machines_accounts_remove_confirm_desc,
} from "#paraglide/messages/community_machines_accounts_remove_confirm_desc"
import { community_members_remove_confirm_title } from "#paraglide/messages/community_members_remove_confirm_title"
import { useId, useRef, useState } from "react"
import { isImeConfirming } from "@/lib/ime"
import { isReactiveOnlyAccountPool, resolveMachineAccountPoolId, type MachineAccountLoginFlow, type MachineAccountPoolId, type MachineAccountPoolState, type MachineAccountSummary } from "@alook/shared"
import { ArrowDown, ArrowUp, Check, CircleAlert, Copy, ExternalLink, Loader2, Lock, MoreVertical, Pencil, Plus, RefreshCw, Trash2, X, XIcon } from "@/components/icons/lucide"
import { toast } from "sonner"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { QuotaRing } from "@/components/community/bots/quota-ring"
import { handleMessageExternalLinkClick } from "@/components/community/messages/markdown/message-external-link"
import { useHorizontalOverflowRail } from "@/components/layout/horizontal-overflow-rail"
import { Alert } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { SURFACE_TONAL_CLASS } from "@/components/ui/surface"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsCount, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useIsMobile } from "@/hooks/use-mobile"
import { copyTextToClipboard } from "@/lib/clipboard"
import { formatQuotaResetInline, remainingPercent } from "@/lib/community/bots/quota-helpers"
import { compactRuntimeLabel } from "@/lib/community/bots/runtime-label"
import { tid } from "@/lib/community/testids"
import { accountPrimaryLimit, formatCooldownReset, formatLoginFlowError, isAccountInCooldown, resolveActiveAccountId, type MachineAccountPoolActions } from "@/lib/community/ws/machine-accounts-events"
import { cn } from "@/lib/utils"

const AUTO_SWITCH_THRESHOLD_OPTIONS = [5, 10, 15, 20] as const
const POOL_TAB_LABELS: Readonly<Record<MachineAccountPoolId, string>> = { claude: "Claude", codex: "Codex", agy: "Antigravity", devin: "Devin", opencode: "OpenCode" }
const createFallbackPool = (poolId: MachineAccountPoolId): MachineAccountPoolState => ({
  poolId, activeAccountId: null, autoSwitchEnabled: false, switchThresholdPercent: 5,
  accounts: [{
    id: "default",
    label: community_settings_server_theme_default(),
    isDefault: true,
    order: 0,
    status: "ready",
  }],
})

function quotaTextTone(pct: number, threshold: number): string {
  return pct <= Math.max(threshold, 5) ? "text-destructive" : pct <= 25 ? "text-warning" : "text-foreground/85"
}

function accountTabLabel(runtimeId: string): string {
  const poolId = resolveMachineAccountPoolId(runtimeId)
  return poolId ? POOL_TAB_LABELS[poolId] : compactRuntimeLabel(runtimeId)
}

function codeInputPrompt(poolId: MachineAccountPoolId): { placeholder: string; hint: string } {
  if (poolId === "devin") {
    return {
      placeholder: community_machines_accounts_paste_signin_code(),
      hint: community_machines_accounts_browser_code_hint(),
    }
  }
  if (poolId === "opencode") {
    return {
      placeholder: community_machines_accounts_opencode_key_placeholder(),
      hint: community_machines_accounts_opencode_key_hint(),
    }
  }
  return {
    placeholder: community_machines_accounts_paste_verification_code(),
    hint: community_machines_accounts_browser_code_hint(),
  }
}

function distinctAccountEmail(account: MachineAccountSummary): string | null {
  const email = account.email?.trim()
  if (!email) return null
  return email.toLowerCase() === account.label.trim().toLowerCase() ? null : email
}

function AccountStatusLine({ account, isActive, autoSwitchEnabled, canAutoSwitch, thresholdPercent, reactiveOnly }: {
  account: MachineAccountSummary; isActive: boolean; autoSwitchEnabled: boolean; canAutoSwitch: boolean; thresholdPercent: number; reactiveOnly: boolean
}) {
  const { status } = account
  if (status === "auth_required") {
    return (
      <span className="flex min-w-0 items-center gap-1.5 text-xs">
        <CircleAlert aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
        <span className="truncate text-warning">{community_machines_accounts_signed_out()}</span>
        <span aria-hidden="true" className="text-muted-foreground/55">·</span>
        <span className="shrink-0 font-medium text-foreground">{community_machines_accounts_sign_in_again()}</span>
      </span>
    )
  }
  if (status === "logging_in" || status === "error") {
    const isErr = status === "error"
    return (
      <span className={cn("flex min-w-0 items-center gap-1.5 text-xs", isErr ? "text-warning" : "text-muted-foreground")}>
        {isErr ? <CircleAlert aria-hidden="true" className="size-3.5 shrink-0" /> : <Loader2 aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-primary motion-reduce:animate-none" />}
        <span className="truncate">
          {isErr ? community_machines_accounts_needs_attention() : auth_action_signing_in()}
        </span>
      </span>
    )
  }
  if (reactiveOnly) {
    if (isAccountInCooldown(account)) {
      const countdown = formatCooldownReset(account.cooldownUntil)
      return (
        <span className="flex min-w-0 items-center gap-1.5 text-xs">
          <CircleAlert aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
          <span className="shrink-0 font-medium text-warning">
            {community_machines_accounts_limit_reached()}
          </span>
          {countdown ? <><span aria-hidden="true" className="text-muted-foreground/55">·</span><span className="truncate text-muted-foreground">{countdown}</span></> : null}
        </span>
      )
    }
    return (
      <span className="truncate text-xs text-muted-foreground">
        {community_shell_daemon_update_status_ready()}
      </span>
    )
  }
  const planName = account.quota?.status === "available" ? account.quota.planName?.trim() || null : null
  const planPrefix = planName ? (
    <>
      <span data-slot="runtime-account-plan" className="max-w-32 shrink-0 truncate text-muted-foreground">
        {planName}
      </span>
      <span aria-hidden="true" className="text-muted-foreground/55">·</span>
    </>
  ) : null
  const limit = accountPrimaryLimit(account)
  if (!limit) {
    const unavailable = (
      <span className="truncate text-xs text-muted-foreground">
        {community_machines_accounts_quota_unavailable()}
      </span>
    )
    if (!planPrefix) return unavailable
    return (
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        {planPrefix}
        {unavailable}
      </span>
    )
  }
  const pct = remainingPercent(limit)
  const switchingSoon = isAccountInCooldown(account) || (canAutoSwitch && autoSwitchEnabled && pct <= thresholdPercent && (isActive || pct <= Math.max(thresholdPercent, 5)))
  const countdown = formatQuotaResetInline(limit)
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-xs">
      {planPrefix}
      <QuotaRing remainingPct={pct} className="size-3.5 shrink-0" />
      <span className={cn("shrink-0 font-medium tabular-nums", quotaTextTone(pct, thresholdPercent))}>
        {community_bots_quota_percent_left({ percent: pct })}
      </span>
      {switchingSoon ? (
        <>
          <span aria-hidden="true" className="text-muted-foreground/55">·</span>
          <span className="truncate font-medium text-warning">
            {community_machines_accounts_switching_soon()}
          </span>
        </>
      ) : countdown ? (
        <><span aria-hidden="true" className="text-muted-foreground/55">·</span><span className="truncate text-muted-foreground">{countdown}</span></>
      ) : null}
    </span>
  )
}

function InlineSignInCard({ poolId, flow, disabled, cancelDisabled, onSubmitCode, onCancel }: {
  poolId: MachineAccountPoolId; flow: MachineAccountLoginFlow; disabled?: boolean; cancelDisabled?: boolean
  onSubmitCode?: (flowId: string, code: string) => unknown | Promise<unknown>
  onCancel?: (flowId?: string) => unknown | Promise<unknown>
}) {
  const [copiedKey, setCopiedKey] = useState<"code" | "link" | null>(null)
  const [codeDraft, setCodeDraft] = useState("")
  const [submittingRequest, setSubmittingRequest] = useState(false)
  const [submittedAgyFlowKey, setSubmittedAgyFlowKey] = useState<string | null>(null)
  const needsCodeInput = flow.status === "awaiting_code"
  const safeError = formatLoginFlowError(flow.error)
  const prompt = codeInputPrompt(poolId)
  const flowSubmitKey = `${flow.flowId}:${flow.status}:${flow.error ?? ""}`
  const submittingCode = submittingRequest || (poolId === "agy" && submittedAgyFlowKey === flowSubmitKey)

  const copyValue = async (kind: "code" | "link", text: string | undefined, message: string) => {
    if (!text) return
    try {
      await copyTextToClipboard(text)
      setCopiedKey(kind)
      toast.success(message)
    } catch {
      toast.error(community_messages_copy_failed())
    }
  }
  const codeSubmitBusy = Boolean(disabled) || submittingCode
  const handleCodeSubmit = async () => {
    const trimmed = codeDraft.trim()
    if (!trimmed || codeSubmitBusy) return
    setSubmittingRequest(true)
    if (poolId === "agy") setSubmittedAgyFlowKey(flowSubmitKey)
    try {
      const ok = await onSubmitCode?.(flow.flowId, trimmed)
      if (ok === false && poolId === "agy") setSubmittedAgyFlowKey(null)
    } catch {
      if (poolId === "agy") setSubmittedAgyFlowKey(null)
    } finally {
      setSubmittingRequest(false)
    }
  }
  return (
    <div data-slot="runtime-account-login-panel" className={`flex flex-col gap-2.5 ${SURFACE_TONAL_CLASS} p-3.5`}>
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-foreground">
          <Loader2 aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-primary motion-reduce:animate-none" />
          <span className="truncate">
            {submittingCode
              ? community_machines_accounts_verifying_sign_in()
              : community_machines_accounts_waiting_sign_in()}
          </span>
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={cancelDisabled}
          className="shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => void onCancel?.(flow.flowId)}
        >
          {common_action_cancel()}
        </Button>
      </div>
      {flow.userCode ? (
        <div data-slot="invite-link-well" className="flex items-center justify-between gap-2 rounded-xl px-3 py-1.5">
          <div className="flex min-w-0 items-baseline gap-2.5">
            <span className="shrink-0 text-xs text-muted-foreground">
              {community_machines_accounts_code_label()}
            </span>
            <code className="truncate font-mono text-sm font-semibold tracking-widest text-foreground select-all">
              {flow.userCode}
            </code>
          </div>
          <IconButton
            type="button"
            variant="ghost"
            size="icon-xs"
            tooltip={copiedKey === "code" ? common_state_copied() : community_machines_accounts_copy_code()}
            aria-label={community_machines_accounts_copy_code()}
            className="-mr-1 size-11 shrink-0 sm:mr-0 sm:size-7"
            onClick={() => void copyValue("code", flow.userCode, community_machines_accounts_code_copied())}
          >
            {copiedKey === "code"
              ? <Check className="size-3.5" aria-hidden="true" />
              : <Copy className="size-3.5" aria-hidden="true" />}
          </IconButton>
        </div>
      ) : null}
      {flow.verificationUrl ? (
        <div className="flex items-center gap-2">
          <Button
            variant="default"
            nativeButton={false}
            className="flex-1 gap-1.5"
            render={
              <a
                href={flow.verificationUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => void handleMessageExternalLinkClick(e, flow.verificationUrl)}
              />
            }
          >
            {community_machines_accounts_open_sign_in()}
            <ExternalLink className="size-3.5" aria-hidden="true" />
          </Button>
          <IconButton
            type="button"
            variant="secondary"
            size="icon"
            tooltip={copiedKey === "link" ? common_state_copied() : community_machines_accounts_copy_link()}
            aria-label={community_machines_accounts_copy_link()}
            className="shrink-0"
            onClick={() => void copyValue("link", flow.verificationUrl, community_machines_accounts_link_copied())}
          >
            {copiedKey === "link"
              ? <Check className="size-3.5" aria-hidden="true" />
              : <Copy className="size-3.5" aria-hidden="true" />}
          </IconButton>
        </div>
      ) : null}
      {needsCodeInput ? (
        <form
          data-slot="runtime-account-code-form"
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            void handleCodeSubmit()
          }}
        >
          <Input value={codeDraft} maxLength={4096} disabled={codeSubmitBusy} placeholder={prompt.placeholder} aria-label={prompt.placeholder} className="h-11 min-w-0 flex-1 font-mono text-xs sm:h-8" onChange={(event) => setCodeDraft(event.target.value)} />
          <Button
            type="submit"
            variant={flow.verificationUrl ? "secondary" : "default"}
            disabled={codeSubmitBusy || !codeDraft.trim()}
            className="shrink-0 gap-1.5 px-3.5"
          >
            {submittingCode ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            <span>
              {submittingCode ? auth_state_verifying() : community_machines_accounts_submit()}
            </span>
          </Button>
        </form>
      ) : null}
      {safeError ? <p className="text-xs text-destructive">{safeError}</p> : null}
      <p className="text-xs leading-relaxed text-muted-foreground">
        {submittingCode
          ? community_machines_accounts_completing_sign_in()
          : needsCodeInput
            ? prompt.hint
            : community_machines_accounts_finish_in_browser()}
      </p>
    </div>
  )
}

export function MachineRuntimeAccountsSection({
  machineId, runtimeId, pool, actions, machineOnline = true, isMobile = false, busy = false, error, unavailableNotice, onRefresh,
}: {
  machineId?: string; runtimeId: string; pool: MachineAccountPoolState; actions?: MachineAccountPoolActions
  machineOnline?: boolean; isMobile?: boolean; busy?: boolean; error?: string; unavailableNotice?: string
  onRefresh?: () => unknown | Promise<unknown>
}) {
  const autoSwitchId = useId()
  const sectionRef = useRef<HTMLDivElement>(null)
  const hoverCapable = useHoverCapable()
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState("")
  const [pendingRemove, setPendingRemove] = useState<{ id: string; label: string } | null>(null)
  const [removingAccount, setRemovingAccount] = useState(false)

  const sortedAccounts = [...pool.accounts].sort((a, b) => a.order - b.order)
  const activeId = resolveActiveAccountId(pool)
  const reactiveOnly = isReactiveOnlyAccountPool(pool.poolId)
  const canAutoSwitch = sortedAccounts.length > 1
  const notice = unavailableNotice ?? error
  const structurallyDisabled = !machineOnline || Boolean(unavailableNotice)
  const disabled = busy || structurallyDisabled
  const activeFlow = pool.loginFlow && (pool.loginFlow.status === "pending" || pool.loginFlow.status === "awaiting_code") ? pool.loginFlow : null
  const failedFlowError = pool.loginFlow?.status === "failed"
    ? (formatLoginFlowError(pool.loginFlow.error) ?? community_machines_accounts_signin_failed())
    : null

  const exitRename = () => {
    sectionRef.current?.focus()
    setRenamingId(null)
  }
  const commitRename = async (accountId: string) => {
    const trimmed = renameDraft.trim()
    exitRename()
    if (trimmed) await actions?.onRenameAccount?.(accountId, trimmed)
  }

  return (
    <div ref={sectionRef} tabIndex={-1} data-slot="machine-runtime-accounts" data-testid={machineId ? tid.machineRuntimeAccountsSection(machineId, runtimeId) : undefined} className="flex min-w-0 flex-col gap-3.5 outline-none">
      {notice ? (
        <Alert variant="warning" compact data-slot="runtime-accounts-notice">
          {notice}
        </Alert>
      ) : null}

      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex min-h-7 items-center justify-between gap-2 px-0.5">
          <div className="flex min-w-0 items-baseline gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">
              {community_machines_accounts_heading()}
            </span>
            {canAutoSwitch && pool.autoSwitchEnabled ? (
              <span className="truncate text-xs text-muted-foreground">
                {`· ${community_machines_accounts_priority_order()}`}
              </span>
            ) : null}
          </div>
          {onRefresh && machineOnline && !reactiveOnly ? (
            <IconButton
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={disabled}
              tooltip={community_machines_accounts_refresh_quotas()}
              aria-label={community_machines_accounts_refresh_quotas()}
              className={
                "-my-2 -mr-2 size-11 shrink-0 text-muted-foreground "
                + "hover:text-foreground sm:my-0 sm:mr-0 sm:size-7"
              }
              onClick={() => void onRefresh()}
            >
              <RefreshCw
                aria-hidden="true"
                className={cn("size-3.5", busy && "animate-spin motion-reduce:animate-none")}
              />
            </IconButton>
          ) : null}
        </div>
        <div
          role="radiogroup"
          aria-label={community_machines_accounts_heading()}
          data-slot="invite-link-well"
          className="flex min-w-0 flex-col gap-1 rounded-2xl p-1.5"
        >
          {sortedAccounts.map((account, index) => {
            const isActive = account.id === activeId
            const canMove = sortedAccounts.length > 1
            const isRenaming = renamingId === account.id
            const showMenu = canMove || !account.isDefault
            const displayEmail = distinctAccountEmail(account)
            const menuButton = (
              <Button
                type="button" variant="ghost" size="icon-sm" disabled={disabled}
                aria-label={community_social_more_actions_for({ name: account.label })}
                data-testid={machineId ? tid.machineRuntimeAccountMenu(machineId, runtimeId, account.id) : undefined}
                className={cn("shrink-0 rounded-lg text-muted-foreground hover:text-foreground", isRenaming && "hidden")}
              >
                <MoreVertical className="size-3.5" aria-hidden="true" />
              </Button>
            )
            return (
              <div
                key={account.id}
                data-slot="runtime-account-row"
                data-selected={isActive ? "true" : undefined}
                data-testid={machineId ? tid.machineRuntimeAccountRow(machineId, runtimeId, account.id) : undefined}
                className={cn(
                  "group/account flex min-w-0 items-center gap-1 rounded-xl px-2.5 transition-colors motion-reduce:transition-none",
                  isActive
                    ? "bg-card shadow-xs ring-1 ring-primary/25 dark:bg-white/7.5 dark:ring-primary/45"
                    : "hover:bg-foreground/4 dark:hover:bg-white/4",
                )}
              >
                {isRenaming ? (
                  <form
                    className="flex min-h-12 min-w-0 flex-1 items-center gap-1.5 py-1.5"
                    onSubmit={(event) => {
                      event.preventDefault()
                      void commitRename(account.id)
                    }}
                  >
                    <Input
                      autoFocus
                      value={renameDraft}
                      maxLength={64}
                      aria-label={community_machines_accounts_name_aria()}
                      className="h-11 min-w-0 flex-1 text-sm sm:h-8"
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onKeyDown={(event) => {
                        if (event.key !== "Escape" || isImeConfirming(event)) return
                        event.stopPropagation()
                        event.nativeEvent.stopImmediatePropagation()
                        exitRename()
                      }}
                    />
                    <IconButton
                      type="submit"
                      variant="ghost"
                      size="icon-xs"
                      tooltip={community_machines_accounts_save_name()}
                      aria-label={community_machines_accounts_save_name()}
                      className="size-11 shrink-0 text-primary sm:size-7"
                    >
                      <Check className="size-3.5" aria-hidden="true" />
                    </IconButton>
                    <IconButton
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      tooltip={common_action_cancel()}
                      aria-label={community_machines_accounts_cancel_rename()}
                      className="size-11 shrink-0 text-muted-foreground sm:size-7"
                      onClick={exitRename}
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </IconButton>
                  </form>
                ) : (
                  <button
                    type="button" role="radio" aria-checked={isActive} disabled={disabled}
                    onClick={() => {
                      if (account.status === "auth_required") void actions?.onStartLogin?.(account.id)
                      else if (!isActive) void actions?.onSwitchAccount?.(account.id)
                    }}
                    className="flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-lg py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/70 disabled:cursor-not-allowed disabled:opacity-60 sm:min-h-10"
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "grid size-4.5 shrink-0 place-items-center rounded-full border transition-colors motion-reduce:transition-none",
                        isActive ? "border-primary bg-primary text-primary-foreground shadow-xs" : "border-muted-foreground/35 bg-background/80 dark:bg-background/30",
                      )}
                    >
                      {isActive ? <Check className="size-2.5" strokeWidth={3} /> : null}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={cn(
                            "truncate text-sm font-medium text-foreground",
                            displayEmail && "shrink-0",
                          )}
                          style={displayEmail ? { maxWidth: "50%" } : undefined}
                        >
                          {account.label}
                        </span>
                        {displayEmail ? (
                          <span
                            data-slot="runtime-account-email"
                            className="min-w-0 truncate text-xs text-muted-foreground"
                          >
                            {displayEmail}
                          </span>
                        ) : null}
                        {canAutoSwitch && pool.autoSwitchEnabled ? <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">#{index + 1}</span> : null}
                        {isActive && canMove ? (
                          <span
                            className={
                              "shrink-0 rounded-full bg-primary/12 px-1.5 py-0.5 text-xs "
                              + "leading-none font-medium text-primary dark:bg-primary/25 dark:text-foreground"
                            }
                          >
                            {community_machines_accounts_badge_active()}
                          </span>
                        ) : null}
                      </span>
                      <AccountStatusLine account={account} isActive={isActive} autoSwitchEnabled={pool.autoSwitchEnabled} canAutoSwitch={canAutoSwitch} thresholdPercent={pool.switchThresholdPercent} reactiveOnly={reactiveOnly} />
                    </span>
                  </button>
                )}

                {showMenu ? (
                  <DropdownMenu>
                    {hoverCapable ? (
                      <Tooltip>
                        <DropdownMenuTrigger render={<TooltipTrigger render={menuButton} />} />
                        <TooltipContent>{community_machines_accounts_actions_label()}</TooltipContent>
                      </Tooltip>
                    ) : (
                      <DropdownMenuTrigger render={menuButton} />
                    )}
                    <DropdownMenuContent
                      finalFocus={false}
                      side={isMobile ? "bottom" : "right"}
                      align={isMobile ? "end" : "start"}
                      sideOffset={isMobile ? 4 : 8}
                      className="min-w-40"
                    >
                      {canMove ? (
                        <>
                          <DropdownMenuItem
                            disabled={index === 0}
                            onClick={() => void actions?.onReorderAccount?.(account.id, "up")}
                          >
                            <ArrowUp className="size-3.5" aria-hidden="true" />
                            {community_machines_accounts_move_up()}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            disabled={index === sortedAccounts.length - 1}
                            onClick={() => void actions?.onReorderAccount?.(account.id, "down")}
                          >
                            <ArrowDown className="size-3.5" aria-hidden="true" />
                            {community_machines_accounts_move_down()}
                          </DropdownMenuItem>
                        </>
                      ) : null}
                      {!account.isDefault ? (
                        <>
                          {canMove ? <DropdownMenuSeparator /> : null}
                          <DropdownMenuItem
                            onClick={() => {
                              setRenamingId(account.id)
                              setRenameDraft(account.label)
                            }}
                          >
                            <Pencil className="size-3.5" aria-hidden="true" />
                            {community_machines_accounts_rename()}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            variant="destructive"
                            onClick={() => setPendingRemove({ id: account.id, label: account.label })}
                          >
                            <Trash2 className="size-3.5" aria-hidden="true" />
                            {common_action_remove()}
                          </DropdownMenuItem>
                        </>
                      ) : null}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
              </div>
            )
          })}
        </div>
      </div>

      <div data-slot="runtime-auto-switch-card" className={`flex flex-col gap-3 ${SURFACE_TONAL_CLASS} p-3.5`}>
        <div className="flex min-w-0 items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <label htmlFor={autoSwitchId} className="cursor-pointer text-sm font-medium text-foreground select-none">
              {reactiveOnly
                ? community_machines_accounts_auto_switch_limit()
                : community_machines_accounts_auto_switch()}
            </label>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {reactiveOnly
                ? community_machines_accounts_auto_switch_limit_desc()
                : community_machines_accounts_auto_switch_low_desc()}
            </p>
          </div>
          <Switch
            id={autoSwitchId}
            checked={pool.autoSwitchEnabled}
            disabled={disabled}
            className="mt-0.5 shrink-0"
            data-testid={machineId ? tid.machineRuntimeAutoSwitch(machineId, runtimeId) : undefined}
            onCheckedChange={(checked) => void actions?.onSetAutoSwitch?.(checked, pool.switchThresholdPercent)}
          />
        </div>
        {!reactiveOnly && pool.autoSwitchEnabled ? (
          <div className="flex min-w-0 items-center justify-between gap-3">
            <span className="truncate text-xs font-medium text-muted-foreground">
              {community_machines_accounts_switch_threshold()}
            </span>
            <Select
              value={String(pool.switchThresholdPercent)}
              disabled={disabled}
              onValueChange={(value) => {
                if (!value) return
                const pct = Number(value)
                if (Number.isFinite(pct) && pct > 0) void actions?.onSetAutoSwitch?.(true, pct)
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={community_machines_accounts_threshold_aria({
                  percent: pool.switchThresholdPercent,
                })}
                className="min-w-28 shrink-0 text-xs font-medium tabular-nums data-[size=sm]:h-8"
              >
                <SelectValue>
                  {community_machines_accounts_below_percent({ percent: pool.switchThresholdPercent })}
                </SelectValue>
              </SelectTrigger>
              <SelectContent align="end" sideOffset={4} alignItemWithTrigger={false} className="min-w-36">
                {AUTO_SWITCH_THRESHOLD_OPTIONS.map((pct) => (
                  <SelectItem key={pct} value={String(pct)} className="text-xs tabular-nums sm:min-h-8">
                    {community_machines_accounts_below_percent({ percent: pct })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
      </div>

      <div className="flex min-w-0 flex-col gap-2.5">
        {failedFlowError ? (
          <Alert variant="error" compact data-slot="runtime-account-login-error">
            {failedFlowError}
          </Alert>
        ) : null}
        {activeFlow ? (
          <InlineSignInCard key={activeFlow.flowId} poolId={pool.poolId} flow={activeFlow} disabled={disabled} cancelDisabled={structurallyDisabled} onSubmitCode={actions?.onSubmitLoginCode} onCancel={actions?.onCancelLogin} />
        ) : (
          <Button
            type="button"
            variant="default"
            size="lg"
            disabled={disabled}
            data-testid={machineId ? tid.machineRuntimeAddAccount(machineId, runtimeId) : undefined}
            className="w-full gap-1.5"
            onClick={() => void actions?.onStartLogin?.()}
          >
            <Plus className="size-4" aria-hidden="true" />
            {community_machines_accounts_add()}
          </Button>
        )}
        <p className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
          <Lock className="size-3 shrink-0" aria-hidden="true" />
          <span>{community_machines_accounts_stored_locally()}</span>
        </p>
      </div>
      <ConfirmDialog
        open={pendingRemove !== null}
        onOpenChange={(next) => { if (!next && !removingAccount) setPendingRemove(null) }}
        title={community_members_remove_confirm_title({ name: pendingRemove?.label ?? "" })}
        description={community_machines_accounts_remove_confirm_desc()}
        confirmLabel={common_action_remove()}
        loading={removingAccount}
        onConfirm={() => {
          if (!pendingRemove || removingAccount) return
          setRemovingAccount(true)
          void Promise.resolve(actions?.onRemoveAccount?.(pendingRemove.id)).finally(() => {
            setRemovingAccount(false)
            setPendingRemove(null)
          })
        }}
      />
    </div>
  )
}

function MachineAccountsDialogBody({
  machineId, machineOnline, isMobile, supportedRuntimeIds, activeRuntimeId, activePool, activeNotice,
  onSelectRuntimeId, getPool, getPoolActions, busy, error, onRefresh,
}: {
  machineId: string; machineOnline: boolean; isMobile: boolean
  supportedRuntimeIds: readonly string[]; activeRuntimeId: string; activePool: MachineAccountPoolState; activeNotice?: string
  onSelectRuntimeId?: (runtimeId: string) => void
  getPool?: (runtimeId: string) => MachineAccountPoolState | undefined
  getPoolActions?: (runtimeId: string) => MachineAccountPoolActions | undefined
  busy: boolean; error?: string; onRefresh?: () => unknown | Promise<unknown>
}) {
  const providerRailKey = supportedRuntimeIds.map((id) => `${id}:${getPool?.(id)?.accounts.length ?? 1}`).join("\0")
  const { onKeyDown: onProviderRailKeyDown, scrollerRef: providerScrollerRef, selectedRef: selectedProviderRef } =
    useHorizontalOverflowRail<HTMLDivElement, HTMLButtonElement>({
      contentKey: providerRailKey,
      selectedKey: activeRuntimeId,
      preserveChildKeyboard: true,
      mapVerticalWheelToHorizontal: true,
      dragToScroll: true,
    })

  return (
    <>
      <div className={cn("shrink-0", isMobile ? "px-4 pb-3" : "px-5 pb-2.5")}>
        {supportedRuntimeIds.length > 1 ? (
          <Tabs className="w-full min-w-0" value={activeRuntimeId} onValueChange={(v) => { if (typeof v === "string") onSelectRuntimeId?.(v) }}>
            <div
              ref={providerScrollerRef}
              className="max-w-full overflow-x-auto overscroll-x-contain snap-x snap-proximity scroll-fade-x scroll-fade-4 scroll-px-3 scrollbar-none py-2 -my-2"
            >
              <TabsList
                aria-label={community_machines_accounts_agents_aria()}
                onKeyDown={onProviderRailKeyDown}
                className="w-max max-w-none flex-nowrap"
              >
                {supportedRuntimeIds.map((runtimeId) => {
                  const count = getPool?.(runtimeId)?.accounts.length ?? 1
                  const isSelected = runtimeId === activeRuntimeId
                  return (
                    <TabsTrigger key={runtimeId} ref={isSelected ? selectedProviderRef : undefined} value={runtimeId} className="gap-1.5">
                      <ProviderLogo provider={runtimeId} className="size-3.5 shrink-0" />
                      <span>{accountTabLabel(runtimeId)}</span>
                      {count > 1 ? (
                        <TabsCount className={cn("font-medium", isSelected ? "bg-primary/14 text-primary dark:bg-primary/25 dark:text-foreground" : "bg-foreground/10 text-muted-foreground dark:bg-white/12")}>
                          {count}
                        </TabsCount>
                      ) : null}
                    </TabsTrigger>
                  )
                })}
              </TabsList>
            </div>
          </Tabs>
        ) : (
          <div className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
            <ProviderLogo provider={activeRuntimeId} className="size-4 shrink-0" />
            <span className="truncate">{accountTabLabel(activeRuntimeId)}</span>
          </div>
        )}
      </div>
      <ScrollArea
        className="flex min-h-0 flex-1 flex-col"
        viewportClassName="min-h-0 flex-1 overflow-x-hidden overflow-y-auto scroll-fade-y scroll-fade-4"
        contentClassName={isMobile ? "px-4 pt-1 pb-3" : "px-5 pt-1 pb-4"}
      >
        <MachineRuntimeAccountsSection
          machineId={machineId}
          runtimeId={activeRuntimeId}
          pool={activePool}
          actions={getPoolActions?.(activeRuntimeId)}
          machineOnline={machineOnline}
          isMobile={isMobile}
          busy={busy}
          error={error}
          unavailableNotice={activeNotice}
          onRefresh={onRefresh}
        />
      </ScrollArea>
    </>
  )
}

export function MachineAccountsDialog({
  open, onOpenChange, machineId, machineName, machineOnline = true,
  supportedRuntimeIds, selectedRuntimeId, onSelectRuntimeId,
  getPool, getPoolActions, busy = false, error, unavailableNotice, getPoolUnavailableNotice, onRefresh,
}: {
  open: boolean; onOpenChange: (open: boolean) => void
  machineId: string; machineName: string; machineOnline?: boolean
  supportedRuntimeIds: readonly string[]; selectedRuntimeId?: string
  onSelectRuntimeId?: (runtimeId: string) => void
  getPool?: (runtimeId: string) => MachineAccountPoolState | undefined
  getPoolActions?: (runtimeId: string) => MachineAccountPoolActions | undefined
  busy?: boolean; error?: string; unavailableNotice?: string
  getPoolUnavailableNotice?: (runtimeId: string) => string | undefined
  onRefresh?: () => unknown | Promise<unknown>
}) {
  const isMobile = useIsMobile()
  const activeRuntimeId = selectedRuntimeId && supportedRuntimeIds.includes(selectedRuntimeId) ? selectedRuntimeId : (supportedRuntimeIds[0] ?? "claude")
  const activePool = getPool?.(activeRuntimeId) ?? createFallbackPool(resolveMachineAccountPoolId(activeRuntimeId) ?? "claude")
  const activeReactive = isReactiveOnlyAccountPool(activePool.poolId)
  const activeNotice = getPoolUnavailableNotice?.(activeRuntimeId) ?? unavailableNotice
  const bodyProps = {
    machineId, machineOnline, isMobile, supportedRuntimeIds, activeRuntimeId, activePool, activeNotice,
    onSelectRuntimeId, getPool, getPoolActions, busy, error, onRefresh,
  }

  if (isMobile) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange} modal>
        <SheetContent
          side="bottom"
          showCloseButton={false}
          data-testid={tid.machineManageAccountsDialog(machineId)}
          className="flex max-h-[min(88dvh,calc(var(--app-overlay-safe-height)-1rem))] w-full max-w-full flex-col overflow-hidden rounded-t-3xl border-t border-border/80 bg-sidebar pb-3 dark:bg-popover"
        >
          <div aria-hidden="true" className="mx-auto mt-2.5 mb-1 h-1 w-9 shrink-0 rounded-full bg-muted-foreground/30" />
          <div className="flex shrink-0 items-start justify-between gap-2 px-4 pt-1 pb-3">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <SheetTitle className="truncate">{community_machines_accounts_dialog_title()}</SheetTitle>
              <SheetDescription className="truncate text-xs text-muted-foreground">{machineName}</SheetDescription>
            </div>
            <IconButton
              type="button"
              variant="ghost"
              size="icon-sm"
              tooltip={community_bots_tasks_close_tooltip()}
              aria-label={community_bots_tasks_close_tooltip()}
              className="-mr-2 size-11 shrink-0 text-muted-foreground hover:text-foreground sm:mr-0 sm:size-7"
              onClick={() => onOpenChange(false)}
            >
              <XIcon className="size-4" aria-hidden="true" />
            </IconButton>
          </div>
          <MachineAccountsDialogBody {...bodyProps} />
        </SheetContent>
      </Sheet>
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} modal>
      <DialogContent
        data-own-padding=""
        data-testid={tid.machineManageAccountsDialog(machineId)}
        className="flex max-h-[min(46rem,calc(var(--app-overlay-safe-height)-2rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-md"
      >
        <DialogHeader className="shrink-0 px-5 pt-4 pb-2.5 pr-12">
          <DialogTitle>{community_machines_accounts_dialog_title()}</DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            {machineName} · {activeReactive
              ? community_machines_accounts_dialog_limit_desc()
              : community_machines_accounts_dialog_low_desc()}
          </DialogDescription>
        </DialogHeader>
        <MachineAccountsDialogBody {...bodyProps} />
      </DialogContent>
    </Dialog>
  )
}
