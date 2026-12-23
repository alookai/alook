import {
  isReactiveOnlyAccountPool,
  MachineAccountsErrorCodeSchema,
  type CommunityMachineAccounts,
  type MachineAccountPoolState,
  type MachineAccountSummary,
  type MachineAccountsErrorCode,
  type MachineAccountsEvent,
  type MachineAccountsOperation,
  type MachineAccountsSnapshot,
} from "@alook/shared"
import {
  remainingPercent,
  resetLabel,
  selectMostConstrainedLimit,
  selectPrimaryPoolLimits,
} from "@/lib/community/bots/quota-helpers"
import { communityKeys } from "@/lib/query-keys"
import type { PresenceMachineEventContext } from "./handler-context"

export interface MachineAccountsCacheEntry {
  readonly snapshot?: MachineAccountsSnapshot
  readonly pendingRequestId?: string
  readonly pendingOperation?: MachineAccountsOperation["type"]
  readonly lastEvent?: MachineAccountsEvent
  readonly error?: string
  readonly errorCode?: string
  readonly reactiveUpdateRequired?: boolean
}

export interface MachineAccountPoolActions {
  readonly onSwitchAccount?: (accountId: string) => unknown | Promise<unknown>
  readonly onSetAutoSwitch?: (enabled: boolean, thresholdPercent: number) => unknown | Promise<unknown>
  readonly onReorderAccount?: (accountId: string, direction: "up" | "down") => unknown | Promise<unknown>
  readonly onRenameAccount?: (accountId: string, label: string) => unknown | Promise<unknown>
  readonly onRemoveAccount?: (accountId: string) => unknown | Promise<unknown>
  readonly onStartLogin?: (accountId?: string) => unknown | Promise<unknown>
  readonly onSubmitLoginCode?: (flowId: string, code: string) => unknown | Promise<unknown>
  readonly onCancelLogin?: (flowId?: string) => unknown | Promise<unknown>
}

const MACHINE_ACCOUNTS_ERROR_MESSAGES: Readonly<Record<MachineAccountsErrorCode, string>> = {
  ACCOUNTS_CONFLICT: "Accounts changed on this machine. Review the updated list and try again.",
  ACCOUNTS_UNAVAILABLE: "Couldn't reach this machine. Try again.",
  ACCOUNT_NOT_FOUND: "That account was already removed.",
  DEFAULT_ACCOUNT_PROTECTED: "The default account can't be renamed or removed.",
  ACCOUNT_LIMIT_REACHED: "Account limit reached for this agent. Remove an account first.",
  INVALID_LABEL: "Enter a valid account name (up to 64 characters).",
  INVALID_REORDER: "Couldn't reorder accounts. Refresh and try again.",
  AGY_VERSION_UNSUPPORTED: "Update Antigravity on this machine to add multiple accounts.",
  LOGIN_IN_PROGRESS: "A sign-in is already in progress for this agent.",
  LOGIN_NOT_FOUND: "That sign-in session is no longer active.",
  LOGIN_CANCELLED: "Sign-in cancelled.",
  LOGIN_TIMEOUT: "Sign-in timed out. Try again.",
  LOGIN_CODE_INVALID: "That code didn't work. Check it and try again.",
  LOGIN_START_FAILED: "Couldn't start sign-in on this machine. Try again.",
  LOGIN_CODE_FAILED: "Couldn't verify that code. Try again.",
  LOGIN_CANCEL_FAILED: "Couldn't cancel sign-in. Try again.",
  LOGIN_NETWORK_ERROR: "Couldn't reach the sign-in service. Check your network or proxy settings and try again.",
  LOGIN_NO_CREDENTIALS: "Sign-in finished, but no isolated credentials were saved. Try again.",
  MACHINE_OFFLINE: "This machine is offline. Reconnect it to manage accounts.",
  DAEMON_UPDATE_REQUIRED: "Update Alook on this machine to manage accounts.",
  RATE_LIMITED: "Too many requests. Wait a moment and try again.",
  INVALID_REQUEST: "Couldn't process that request. Try again.",
}

export function parseMachineAccountsErrorCode(
  code: string | undefined,
): MachineAccountsErrorCode | undefined {
  const parsed = MachineAccountsErrorCodeSchema.safeParse(code)
  return parsed.success ? parsed.data : undefined
}

export function formatMachineAccountsError(
  code: string | undefined,
  fallback = "Couldn't update accounts on this machine. Try again.",
): string {
  const known = parseMachineAccountsErrorCode(code)
  return known ? MACHINE_ACCOUNTS_ERROR_MESSAGES[known] : fallback
}

export function formatLoginFlowError(rawError: string | undefined): string | null {
  if (!rawError) return null
  return formatMachineAccountsError(rawError, "Sign-in didn't finish. Try again.")
}

export function accountPrimaryLimit(account: MachineAccountSummary) {
  if (account.quota?.status !== "available" || account.quota.limits.length === 0) return null
  return selectMostConstrainedLimit(selectPrimaryPoolLimits(account.quota.limits))
}

export function resolveActiveAccountId(pool: MachineAccountPoolState): string | null {
  return pool.activeAccountId ?? (pool.accounts.find((a) => a.isDefault) ?? pool.accounts[0])?.id ?? null
}

export function isAccountInCooldown(account: MachineAccountSummary, nowMs = Date.now()): boolean {
  if (!account.cooldownUntil) return false
  const parsed = Date.parse(account.cooldownUntil)
  return Number.isFinite(parsed) && parsed > nowMs
}

export function formatCooldownReset(cooldownUntil: string | undefined, nowMs = Date.now()): string | null {
  if (!cooldownUntil) return null
  const label = resetLabel({ resetsAt: cooldownUntil }, nowMs)
  return label === "Reset unavailable" ? null : label.replace(/^Resets/, "resets")
}

export function hasPoolAttention(pool: MachineAccountPoolState | undefined): boolean {
  if (!pool || pool.accounts.length === 0) return false
  const active = pool.accounts.find((a) => a.id === resolveActiveAccountId(pool))
  if (!active) return false
  if (active.status === "auth_required" || active.status === "error" || isAccountInCooldown(active)) return true
  const limit = accountPrimaryLimit(active)
  return limit !== null && remainingPercent(limit) <= Math.max(pool.switchThresholdPercent, 5)
}

export function handleMachineAccounts(
  event: CommunityMachineAccounts,
  { queryClient }: PresenceMachineEventContext,
): void {
  const key = communityKeys.machineAccounts(event.machineId)
  queryClient.setQueryData<MachineAccountsCacheEntry>(key, (prev) => {
    const matchesPending = Boolean(
      event.requestId && prev?.pendingRequestId && prev.pendingRequestId === event.requestId,
    )
    const keepPending = Boolean(prev?.pendingRequestId && !matchesPending)
    const allowRewind = matchesPending && prev?.pendingOperation === "list"
    const isFreshSnapshot =
      !prev?.snapshot
      || event.snapshot.revision >= prev.snapshot.revision
      || allowRewind
    const snapshot = isFreshSnapshot ? event.snapshot : prev.snapshot
    const applyEventError = Boolean(event.error) && (!event.requestId || matchesPending)
    const hasReactivePool = Boolean(snapshot?.pools.some((pool) => isReactiveOnlyAccountPool(pool.poolId)))

    return {
      snapshot,
      ...(keepPending
        ? {
            pendingRequestId: prev?.pendingRequestId,
            pendingOperation: prev?.pendingOperation,
          }
        : {}),
      lastEvent: event.event ?? prev?.lastEvent,
      ...(!hasReactivePool && prev?.reactiveUpdateRequired ? { reactiveUpdateRequired: true } : {}),
      ...(applyEventError && event.error
        ? {
            error: formatMachineAccountsError(event.error.code),
            errorCode: event.error.code,
          }
        : matchesPending
          ? {}
          : {
              ...(prev?.error ? { error: prev.error } : {}),
              ...(prev?.errorCode ? { errorCode: prev.errorCode } : {}),
            }),
    }
  })
}
