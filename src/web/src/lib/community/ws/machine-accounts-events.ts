import * as m from "#paraglide/messages"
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
  formatQuotaResetInline,
  remainingPercent,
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

const MACHINE_ACCOUNTS_ERROR_MESSAGES: Readonly<Record<MachineAccountsErrorCode, () => string>> = {
  ACCOUNTS_CONFLICT: () => m.community_machines_accounts_err_conflict(),
  ACCOUNTS_UNAVAILABLE: () => m.community_machines_accounts_err_unavailable(),
  ACCOUNT_NOT_FOUND: () => m.community_machines_accounts_err_not_found(),
  DEFAULT_ACCOUNT_PROTECTED: () => m.community_machines_accounts_err_default_protected(),
  ACCOUNT_LIMIT_REACHED: () => m.community_machines_accounts_err_limit_reached(),
  INVALID_LABEL: () => m.community_machines_accounts_err_invalid_label(),
  INVALID_REORDER: () => m.community_machines_accounts_err_invalid_reorder(),
  AGY_VERSION_UNSUPPORTED: () => m.community_machines_accounts_err_agy_unsupported(),
  LOGIN_IN_PROGRESS: () => m.community_machines_accounts_err_login_in_progress(),
  LOGIN_NOT_FOUND: () => m.community_machines_accounts_err_login_not_found(),
  LOGIN_CANCELLED: () => m.community_machines_accounts_err_login_cancelled(),
  LOGIN_TIMEOUT: () => m.community_machines_accounts_err_login_timeout(),
  LOGIN_CODE_INVALID: () => m.community_machines_accounts_err_login_code_invalid(),
  LOGIN_START_FAILED: () => m.community_machines_accounts_err_login_start_failed(),
  LOGIN_CODE_FAILED: () => m.community_machines_accounts_err_login_code_failed(),
  LOGIN_CANCEL_FAILED: () => m.community_machines_accounts_err_login_cancel_failed(),
  LOGIN_NETWORK_ERROR: () => m.community_machines_accounts_err_login_network(),
  LOGIN_NO_CREDENTIALS: () => m.community_machines_accounts_err_login_no_credentials(),
  MACHINE_OFFLINE: () => m.community_machines_accounts_err_machine_offline(),
  DAEMON_UPDATE_REQUIRED: () => m.community_machines_accounts_err_daemon_update_required(),
  RATE_LIMITED: () => m.auth_error_rate_limited(),
  INVALID_REQUEST: () => m.community_machines_accounts_err_invalid_request(),
}

export function parseMachineAccountsErrorCode(
  code: string | undefined,
): MachineAccountsErrorCode | undefined {
  const normalized = typeof code === "string" ? code.trim().toUpperCase() : undefined
  const parsed = MachineAccountsErrorCodeSchema.safeParse(normalized)
  return parsed.success ? parsed.data : undefined
}

export function formatMachineAccountsError(
  code: string | undefined,
  fallback = m.community_machines_accounts_err_fallback(),
): string {
  const known = parseMachineAccountsErrorCode(code)
  return known ? MACHINE_ACCOUNTS_ERROR_MESSAGES[known]() : fallback
}

export function formatLoginFlowError(rawError: string | undefined): string | null {
  if (!rawError) return null
  return formatMachineAccountsError(rawError, m.community_machines_accounts_signin_failed())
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
  return formatQuotaResetInline({ resetsAt: cooldownUntil }, nowMs)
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
