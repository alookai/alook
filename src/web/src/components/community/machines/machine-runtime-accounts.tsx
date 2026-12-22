"use client"

import { useId, useRef, useState } from "react"
import { isReactiveOnlyAccountPool, resolveMachineAccountPoolId, type MachineAccountLoginFlow, type MachineAccountPoolId, type MachineAccountPoolState, type MachineAccountSummary } from "@alook/shared"
import { ArrowDown, ArrowUp, Check, ChevronDown, CircleAlert, Copy, ExternalLink, Loader2, Lock, MoreVertical, Pencil, Plus, RefreshCw, Trash2, X, XIcon } from "@/components/icons/lucide"
import { toast } from "sonner"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { QuotaRing } from "@/components/community/bots/quota-ring"
import { handleMessageExternalLinkClick } from "@/components/community/messages/markdown/message-external-link"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useIsMobile } from "@/hooks/use-mobile"
import { copyTextToClipboard } from "@/lib/clipboard"
import { remainingPercent, resetLabel } from "@/lib/community/bots/quota-helpers"
import { compactRuntimeLabel } from "@/lib/community/bots/runtime-label"
import { tid } from "@/lib/community/testids"
import { accountPrimaryLimit, formatCooldownReset, formatLoginFlowError, isAccountInCooldown, resolveActiveAccountId, type MachineAccountPoolActions } from "@/lib/community/ws/machine-accounts-events"
import { cn } from "@/lib/utils"

const AUTO_SWITCH_THRESHOLD_OPTIONS = [5, 10, 15, 20] as const
const POOL_TAB_LABELS: Readonly<Record<MachineAccountPoolId, string>> = { claude: "Claude", codex: "Codex", agy: "Antigravity", devin: "Devin", opencode: "OpenCode" }

const createFallbackPool = (poolId: MachineAccountPoolId): MachineAccountPoolState => ({
  poolId, activeAccountId: null, autoSwitchEnabled: false, switchThresholdPercent: 5,
  accounts: [{ id: "default", label: "Default", isDefault: true, order: 0, status: "ready" }],
})

function quotaTextTone(pct: number, threshold: number): string {
  return pct <= Math.max(threshold, 5) ? "text-destructive" : pct <= 25 ? "text-warning" : "text-foreground/85"
}

function accountTabLabel(runtimeId: string): string {
  const poolId = resolveMachineAccountPoolId(runtimeId)
  return poolId ? POOL_TAB_LABELS[poolId] : compactRuntimeLabel(runtimeId)
}

function AccountStatusLine({ account, isActive, autoSwitchEnabled, canAutoSwitch, thresholdPercent, reactiveOnly }: {
  account: MachineAccountSummary; isActive: boolean; autoSwitchEnabled: boolean; canAutoSwitch: boolean; thresholdPercent: number; reactiveOnly: boolean
}) {
  const { status } = account
  if (status === "auth_required") {
    return (
      <span className="flex min-w-0 items-center gap-1.5 text-xs">
        <CircleAlert aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
        <span className="truncate text-warning">Signed out</span>
        <span aria-hidden="true" className="text-muted-foreground/60">·</span>
        <span className="shrink-0 font-medium text-foreground">Sign in again</span>
      </span>
    )
  }
  if (status === "logging_in" || status === "error") {
    const isErr = status === "error"
    return (
      <span className={cn("flex min-w-0 items-center gap-1.5 text-xs", isErr ? "text-warning" : "text-muted-foreground")}>
        {isErr ? <CircleAlert aria-hidden="true" className="size-3.5 shrink-0" /> : <Loader2 aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-primary motion-reduce:animate-none" />}
        <span className="truncate">{isErr ? "Needs attention" : "Signing in…"}</span>
      </span>
    )
  }
  if (reactiveOnly) {
    if (isAccountInCooldown(account)) {
      const countdown = formatCooldownReset(account.cooldownUntil)
      return (
        <span className="flex min-w-0 items-center gap-1.5 text-xs">
          <CircleAlert aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
          <span className="shrink-0 font-medium text-warning">Rate limited</span>
          {countdown ? <><span aria-hidden="true" className="text-muted-foreground/60">·</span><span className="truncate text-muted-foreground">{countdown}</span></> : null}
        </span>
      )
    }
    return <span className="truncate text-xs text-muted-foreground">Ready</span>
  }
  const limit = accountPrimaryLimit(account)
  if (!limit) return <span className="truncate text-xs text-muted-foreground">Quota unavailable</span>
  const pct = remainingPercent(limit)
  const switchingSoon = isAccountInCooldown(account) || (canAutoSwitch && autoSwitchEnabled && pct <= thresholdPercent && (isActive || pct <= Math.max(thresholdPercent, 5)))
  const rawReset = resetLabel(limit)
  const countdown = rawReset === "Reset unavailable" ? null : rawReset.replace(/^Resets/, "resets")
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-xs">
      <QuotaRing remainingPct={pct} className="size-3.5 shrink-0" />
      <span className={cn("shrink-0 font-mono font-medium tabular-nums", quotaTextTone(pct, thresholdPercent))}>{pct}% left</span>
      {switchingSoon ? (
        <>
          <span aria-hidden="true" className="text-muted-foreground/60">·</span>
          <span className="truncate font-medium text-warning">Switching soon</span>
        </>
      ) : countdown ? (
        <>
          <span aria-hidden="true" className="text-muted-foreground/60">·</span>
          <span className="truncate text-muted-foreground">{countdown}</span>
        </>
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
  const needsCodeInput = flow.status === "awaiting_code"
  const safeError = formatLoginFlowError(flow.error)
  const copyValue = async (kind: "code" | "link", text: string | undefined, message: string) => {
    if (!text) return
    try {
      await copyTextToClipboard(text)
      setCopiedKey(kind)
      toast.success(message)
    } catch {
      toast.error("Copy failed")
    }
  }
  return (
    <div data-slot="runtime-account-login-panel" className="flex flex-col gap-2 rounded-xl border border-border/75 bg-muted/40 p-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-foreground">
          <Loader2 aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-primary motion-reduce:animate-none" />
          <span className="truncate">Waiting for sign-in…</span>
        </span>
        <Button type="button" variant="ghost" size="sm" disabled={cancelDisabled} className="h-10 shrink-0 px-2.5 text-xs text-muted-foreground hover:text-foreground sm:h-7 sm:px-2" onClick={() => void onCancel?.(flow.flowId)}>
          Cancel
        </Button>
      </div>
      {flow.userCode ? (
        <div data-slot="invite-link-well" className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="shrink-0 text-xs text-muted-foreground">Code</span>
            <code className="truncate font-mono text-sm font-semibold tracking-wider text-foreground select-all">{flow.userCode}</code>
          </div>
          <IconButton type="button" variant="ghost" size="icon-xs" tooltip={copiedKey === "code" ? "Copied" : "Copy sign-in code"} aria-label="Copy sign-in code" className="size-9 shrink-0 sm:size-7" onClick={() => void copyValue("code", flow.userCode, "Sign-in code copied")}>
            {copiedKey === "code" ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
          </IconButton>
        </div>
      ) : null}
      {flow.verificationUrl ? (
        <div className="flex items-center gap-1.5">
          <Button
            variant="default" size="sm" nativeButton={false} className="min-h-10 flex-1 gap-1.5 sm:min-h-8"
            render={<a href={flow.verificationUrl} target="_blank" rel="noopener noreferrer" onClick={(e) => void handleMessageExternalLinkClick(e, flow.verificationUrl)} />}
          >
            Open sign-in page
            <ExternalLink className="size-3.5" aria-hidden="true" />
          </Button>
          <IconButton type="button" variant="outline" size="icon-sm" tooltip={copiedKey === "link" ? "Copied" : "Copy sign-in link"} aria-label="Copy sign-in link" className="size-10 shrink-0 sm:size-8" onClick={() => void copyValue("link", flow.verificationUrl, "Sign-in link copied")}>
            {copiedKey === "link" ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
          </IconButton>
        </div>
      ) : null}
      {needsCodeInput ? (
        <form
          data-slot="runtime-account-code-form"
          className="flex items-center gap-1.5"
          onSubmit={(event) => {
            event.preventDefault()
            const trimmed = codeDraft.trim()
            if (trimmed) void onSubmitCode?.(flow.flowId, trimmed)
          }}
        >
          <Input value={codeDraft} maxLength={512} disabled={disabled} placeholder={poolId === "devin" ? "Paste sign-in token" : poolId === "opencode" ? "Paste OpenCode API key (or provider:key)" : "Paste verification code"} aria-label={poolId === "devin" ? "Paste sign-in token" : poolId === "opencode" ? "Paste OpenCode API key (or provider:key)" : "Paste verification code"} className="h-10 min-w-0 flex-1 font-mono text-xs sm:h-8" onChange={(event) => setCodeDraft(event.target.value)} />
          <Button type="submit" size="sm" disabled={disabled || !codeDraft.trim()} className="min-h-10 shrink-0 sm:min-h-8">Submit</Button>
        </form>
      ) : null}
      {safeError ? <p className="text-xs text-destructive">{safeError}</p> : null}
      <p className="text-xs leading-relaxed text-muted-foreground">
        {needsCodeInput ? (poolId === "devin" ? "Sign in with the link above, then paste the token shown in your browser." : poolId === "opencode" ? "Create an API key at opencode.ai/auth, then paste it above." : "Sign in with the link above, then paste the code shown in your browser.") : "Finish signing in your browser — this list updates automatically."}
      </p>
    </div>
  )
}

export function MachineRuntimeAccountsSection({
  machineId, runtimeId, pool, actions, machineOnline = true, isMobile = false, busy = false, error, unavailableNotice,
}: {
  machineId?: string; runtimeId: string; pool: MachineAccountPoolState; actions?: MachineAccountPoolActions
  machineOnline?: boolean; isMobile?: boolean; busy?: boolean; error?: string; unavailableNotice?: string
}) {
  const autoSwitchId = useId()
  const sectionRef = useRef<HTMLDivElement>(null)
  const hoverCapable = useHoverCapable()
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState("")

  const sortedAccounts = [...pool.accounts].sort((a, b) => a.order - b.order)
  const activeId = resolveActiveAccountId(pool)
  const reactiveOnly = isReactiveOnlyAccountPool(pool.poolId)
  const canAutoSwitch = sortedAccounts.length > 1
  const notice = unavailableNotice ?? error
  const structurallyDisabled = !machineOnline || Boolean(unavailableNotice)
  const disabled = busy || structurallyDisabled
  const activeFlow = pool.loginFlow && (pool.loginFlow.status === "pending" || pool.loginFlow.status === "awaiting_code") ? pool.loginFlow : null
  const failedFlowError = pool.loginFlow?.status === "failed"
    ? (formatLoginFlowError(pool.loginFlow.error) ?? "Sign-in didn't finish. Try again.")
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
    <div ref={sectionRef} tabIndex={-1} data-slot="machine-runtime-accounts" data-testid={machineId ? tid.machineRuntimeAccountsSection(machineId, runtimeId) : undefined} className="flex min-w-0 flex-col gap-3 outline-none">
      {notice ? (
        <div data-slot="runtime-accounts-notice" className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/5 px-2.5 py-2 text-xs text-muted-foreground">
          <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <span className="min-w-0 flex-1 leading-relaxed">{notice}</span>
        </div>
      ) : null}

      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-xs font-medium text-muted-foreground">Accounts</span>
          {canAutoSwitch && pool.autoSwitchEnabled ? <span className="text-xs text-muted-foreground/80">Priority order</span> : null}
        </div>
        <div role="radiogroup" aria-label="Accounts" className="flex min-w-0 flex-col gap-0.5">
          {sortedAccounts.map((account, index) => {
            const isActive = account.id === activeId
            const prevIsActive = index > 0 && sortedAccounts[index - 1]?.id === activeId
            const canMove = sortedAccounts.length > 1
            const isRenaming = renamingId === account.id
            const showMenu = canMove || !account.isDefault
            const menuButton = (
              <Button
                type="button" variant="ghost" size="icon-xs" disabled={disabled}
                aria-label={`More actions for ${account.label}`}
                data-testid={machineId ? tid.machineRuntimeAccountMenu(machineId, runtimeId, account.id) : undefined}
                className={cn("size-11 shrink-0 rounded-md text-muted-foreground hover:text-foreground sm:size-7", isRenaming && "hidden")}
              >
                <MoreVertical className="size-3.5" aria-hidden="true" />
              </Button>
            )
            return (
              <div key={account.id} className="flex min-w-0 flex-col">
                {index > 0 && !isActive && !prevIsActive ? <Separator className="mx-1 w-auto bg-border/50" /> : null}
                <div
                  data-slot="runtime-account-row"
                  data-selected={isActive ? "true" : undefined}
                  data-testid={machineId ? tid.machineRuntimeAccountRow(machineId, runtimeId, account.id) : undefined}
                  className={cn("group/account -mx-2 flex min-w-0 items-center gap-1 rounded-xl px-2 transition-colors motion-reduce:transition-none", isActive ? "bg-accent/55 dark:bg-accent/45" : "hover:bg-foreground/4")}
                >
                  {isRenaming ? (
                    <form
                      className="flex min-h-11 min-w-0 flex-1 items-center gap-1.5 py-1.5"
                      onSubmit={(event) => {
                        event.preventDefault()
                        void commitRename(account.id)
                      }}
                    >
                      <Input
                        autoFocus value={renameDraft} maxLength={64} aria-label="Account name" className="h-8 min-w-0 flex-1 text-sm"
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onKeyDown={(event) => {
                          if (event.key !== "Escape") return
                          event.stopPropagation()
                          event.nativeEvent.stopImmediatePropagation()
                          exitRename()
                        }}
                      />
                      <IconButton type="submit" variant="ghost" size="icon-xs" tooltip="Save name" aria-label="Save name" className="size-9 shrink-0 text-primary sm:size-7"><Check className="size-3.5" aria-hidden="true" /></IconButton>
                      <IconButton type="button" variant="ghost" size="icon-xs" tooltip="Cancel" aria-label="Cancel rename" className="size-9 shrink-0 text-muted-foreground sm:size-7" onClick={exitRename}><X className="size-3.5" aria-hidden="true" /></IconButton>
                    </form>
                  ) : (
                    <button
                      type="button" role="radio" aria-checked={isActive} disabled={disabled}
                      onClick={() => {
                        if (account.status === "auth_required") void actions?.onStartLogin?.(account.id)
                        else if (!isActive) void actions?.onSwitchAccount?.(account.id)
                      }}
                      className="flex min-h-11 min-w-0 flex-1 items-start gap-2.5 rounded-lg py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/70 disabled:cursor-not-allowed disabled:opacity-60 sm:min-h-10"
                    >
                      <span aria-hidden="true" className={cn("mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border transition-colors motion-reduce:transition-none", isActive ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/45 bg-transparent")}>
                        {isActive ? <Check className="size-2.5" strokeWidth={3} /> : null}
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="truncate text-sm font-medium text-foreground">{account.label}</span>
                        <AccountStatusLine account={account} isActive={isActive} autoSwitchEnabled={pool.autoSwitchEnabled} canAutoSwitch={canAutoSwitch} thresholdPercent={pool.switchThresholdPercent} reactiveOnly={reactiveOnly} />
                      </span>
                    </button>
                  )}

                  {showMenu ? (
                    <DropdownMenu>
                      {hoverCapable ? (
                        <Tooltip>
                          <DropdownMenuTrigger render={<TooltipTrigger render={menuButton} />} />
                          <TooltipContent>Account actions</TooltipContent>
                        </Tooltip>
                      ) : (
                        <DropdownMenuTrigger render={menuButton} />
                      )}
                      <DropdownMenuContent finalFocus={false} side={isMobile ? "bottom" : "right"} align={isMobile ? "end" : "start"} sideOffset={isMobile ? 4 : 8} className="min-w-40">
                        {canMove ? (
                          <>
                            <DropdownMenuItem disabled={index === 0} onClick={() => void actions?.onReorderAccount?.(account.id, "up")}>
                              <ArrowUp className="size-3.5" aria-hidden="true" />
                              Move up
                            </DropdownMenuItem>
                            <DropdownMenuItem disabled={index === sortedAccounts.length - 1} onClick={() => void actions?.onReorderAccount?.(account.id, "down")}>
                              <ArrowDown className="size-3.5" aria-hidden="true" />
                              Move down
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
                              Rename
                            </DropdownMenuItem>
                            <DropdownMenuItem variant="destructive" onClick={() => void actions?.onRemoveAccount?.(account.id)}>
                              <Trash2 className="size-3.5" aria-hidden="true" />
                              Remove
                            </DropdownMenuItem>
                          </>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      </div>

      <Separator />

      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <label htmlFor={autoSwitchId} className="cursor-pointer text-sm font-medium text-foreground select-none">{reactiveOnly ? "Auto-switch on rate limit" : "Auto-switch"}</label>
          <div className="flex shrink-0 items-center gap-2">
            {!reactiveOnly && pool.autoSwitchEnabled ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <button
                      type="button" disabled={disabled}
                      aria-label={`Auto-switch threshold: Below ${pool.switchThresholdPercent}%`}
                      className="inline-flex h-8 items-center gap-1 rounded-lg border border-border bg-background/80 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none sm:h-7"
                    />
                  }
                >
                  <span className="tabular-nums">Below {pool.switchThresholdPercent}%</span>
                  <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" sideOffset={4} className="min-w-36">
                  {AUTO_SWITCH_THRESHOLD_OPTIONS.map((pct) => (
                    <DropdownMenuItem key={pct} onClick={() => void actions?.onSetAutoSwitch?.(true, pct)}>
                      <span className="flex-1 tabular-nums">Below {pct}%</span>
                      {pool.switchThresholdPercent === pct ? <Check className="size-3.5 text-primary" aria-hidden="true" /> : null}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
            <Switch id={autoSwitchId} checked={pool.autoSwitchEnabled} disabled={disabled} data-testid={machineId ? tid.machineRuntimeAutoSwitch(machineId, runtimeId) : undefined} onCheckedChange={(checked) => void actions?.onSetAutoSwitch?.(checked, pool.switchThresholdPercent)} />
          </div>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">{reactiveOnly ? "Switches to the next account when a rate limit is hit." : "Switches to the next account with quota left on the next turn."}</p>
      </div>

      <Separator />

      <div className="flex min-w-0 flex-col gap-2">
        {failedFlowError ? (
          <p role="alert" data-slot="runtime-account-login-error" className="text-xs text-destructive">{failedFlowError}</p>
        ) : null}
        {activeFlow ? (
          <InlineSignInCard key={activeFlow.flowId} poolId={pool.poolId} flow={activeFlow} disabled={disabled} cancelDisabled={structurallyDisabled} onSubmitCode={actions?.onSubmitLoginCode} onCancel={actions?.onCancelLogin} />
        ) : (
          <Button type="button" variant="outline" size="sm" disabled={disabled} data-testid={machineId ? tid.machineRuntimeAddAccount(machineId, runtimeId) : undefined} className="min-h-11 w-full gap-1.5 sm:min-h-9" onClick={() => void actions?.onStartLogin?.()}>
            <Plus className="size-3.5" aria-hidden="true" />
            Add account
          </Button>
        )}
        <p className="flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
          <Lock className="size-3 shrink-0" aria-hidden="true" />
          <span>Stored only on this computer</span>
        </p>
      </div>
    </div>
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

  const body = (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex items-start justify-between gap-2">
        {supportedRuntimeIds.length > 1 ? (
          <Tabs className="min-w-0 flex-1" value={activeRuntimeId} onValueChange={(v) => { if (typeof v === "string") onSelectRuntimeId?.(v) }}>
            <TabsList className="flex w-full flex-wrap justify-start gap-1 p-1 group-data-horizontal/tabs:h-auto overflow-visible">
              {supportedRuntimeIds.map((runtimeId) => {
                const count = getPool?.(runtimeId)?.accounts.length ?? 1
                return (
                  <TabsTrigger key={runtimeId} value={runtimeId} className="h-auto gap-1.5 max-sm:min-h-9">
                    <ProviderLogo provider={runtimeId} className="size-3.5 shrink-0" />
                    <span>{accountTabLabel(runtimeId)}</span>
                    {count > 1 ? <span className="font-mono text-xs text-muted-foreground tabular-nums">{count}</span> : null}
                  </TabsTrigger>
                )
              })}
            </TabsList>
          </Tabs>
        ) : (
          <span className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
            <ProviderLogo provider={activeRuntimeId} className="size-4 shrink-0" />
            <span className="truncate">{accountTabLabel(activeRuntimeId)}</span>
          </span>
        )}
        {onRefresh && machineOnline && !activeReactive ? (
          <IconButton type="button" variant="ghost" size="icon-xs" disabled={busy || Boolean(activeNotice)} tooltip="Refresh quotas" aria-label="Refresh quotas" className="size-9 shrink-0 text-muted-foreground hover:text-foreground sm:size-7" onClick={() => void onRefresh()}>
            <RefreshCw aria-hidden="true" className={cn("size-3.5", busy && "animate-spin motion-reduce:animate-none")} />
          </IconButton>
        ) : null}
      </div>
      <MachineRuntimeAccountsSection machineId={machineId} runtimeId={activeRuntimeId} pool={activePool} actions={getPoolActions?.(activeRuntimeId)} machineOnline={machineOnline} isMobile={isMobile} busy={busy} error={error} unavailableNotice={activeNotice} />
    </div>
  )

  if (isMobile) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange} modal>
        <SheetContent side="bottom" showCloseButton={false} data-testid={tid.machineManageAccountsDialog(machineId)} className="flex max-h-[min(86dvh,calc(var(--app-overlay-safe-height)-1rem))] w-full max-w-full flex-col overflow-hidden rounded-t-2xl border-t bg-popover pb-3">
          <div aria-hidden="true" className="mx-auto mt-2.5 mb-1 h-1 w-9 shrink-0 rounded-full bg-muted-foreground/25" />
          <div className="flex shrink-0 items-start justify-between gap-2 px-4 pt-1 pb-3">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <SheetTitle className="truncate text-base font-semibold text-foreground">Manage accounts</SheetTitle>
              <SheetDescription className="truncate text-xs text-muted-foreground">{machineName}</SheetDescription>
            </div>
            <IconButton type="button" variant="ghost" size="icon-sm" tooltip="Close" aria-label="Close" className="-mr-2 size-11 shrink-0 text-muted-foreground hover:text-foreground" onClick={() => onOpenChange(false)}>
              <XIcon className="size-4" aria-hidden="true" />
            </IconButton>
          </div>
          <Separator />
          <ScrollArea className="flex min-h-0 flex-1 flex-col" viewportClassName="min-h-0 flex-1 overflow-x-hidden overflow-y-auto" contentClassName="px-4 pt-3 pb-4">{body}</ScrollArea>
        </SheetContent>
      </Sheet>
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} modal>
      <DialogContent data-testid={tid.machineManageAccountsDialog(machineId)} className="flex max-h-[min(44rem,calc(var(--app-overlay-safe-height)-2rem))] flex-col overflow-hidden sm:max-w-md">
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle>Manage accounts</DialogTitle>
          <DialogDescription>{machineName} · {activeReactive ? "Add extra accounts and switch automatically when a rate limit is hit." : "Add extra accounts and switch automatically when quota runs low."}</DialogDescription>
        </DialogHeader>
        <ScrollArea className="-mx-2 flex min-h-0 flex-1 flex-col" viewportClassName="min-h-0 flex-1 overflow-x-hidden overflow-y-auto" contentClassName="px-2 pb-1">{body}</ScrollArea>
      </DialogContent>
    </Dialog>
  )
}
