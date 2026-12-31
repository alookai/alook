import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, describe, expect, it } from "vitest"
import type { MachineAccountsErrorCode } from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import {
  formatCooldownReset,
  formatLoginFlowError,
  formatMachineAccountsError,
  handleMachineAccounts,
  type MachineAccountsCacheEntry,
} from "./machine-accounts-events"

const ALL_ERROR_CODES: readonly MachineAccountsErrorCode[] = [
  "ACCOUNTS_CONFLICT",
  "ACCOUNTS_UNAVAILABLE",
  "ACCOUNT_NOT_FOUND",
  "DEFAULT_ACCOUNT_PROTECTED",
  "ACCOUNT_LIMIT_REACHED",
  "INVALID_LABEL",
  "INVALID_REORDER",
  "AGY_VERSION_UNSUPPORTED",
  "LOGIN_IN_PROGRESS",
  "LOGIN_NOT_FOUND",
  "LOGIN_CANCELLED",
  "LOGIN_TIMEOUT",
  "LOGIN_CODE_INVALID",
  "LOGIN_START_FAILED",
  "LOGIN_CODE_FAILED",
  "LOGIN_CANCEL_FAILED",
  "LOGIN_NETWORK_ERROR",
  "LOGIN_NO_CREDENTIALS",
  "MACHINE_OFFLINE",
  "DAEMON_UPDATE_REQUIRED",
  "RATE_LIMITED",
  "INVALID_REQUEST",
]

describe("machine-accounts-events localization", () => {
  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("localizes all 22 machine account error codes, default fallbacks, and login flow errors across locales", () => {
    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale, { reload: false })
      for (const code of ALL_ERROR_CODES) {
        const message = formatMachineAccountsError(code)
        expect(message.length).toBeGreaterThan(0)
        expect(message).not.toBe(code)
      }
      expect(formatMachineAccountsError("RATE_LIMITED")).toBe(m.auth_error_rate_limited())
      expect(formatMachineAccountsError("UNKNOWN_CODE")).toBe(
        m.community_machines_accounts_err_fallback(),
      )
      expect(formatMachineAccountsError(undefined)).toBe(
        m.community_machines_accounts_err_fallback(),
      )
      expect(formatLoginFlowError(undefined)).toBeNull()
      expect(formatLoginFlowError("LOGIN_TIMEOUT")).toBe(
        m.community_machines_accounts_err_login_timeout(),
      )
      expect(formatLoginFlowError("UNEXPECTED_LOGIN_ERR")).toBe(
        m.community_machines_accounts_signin_failed(),
      )
    }
  })

  it("stores localized error copy in cache on handleMachineAccounts and formats cooldown reset", () => {
    setLocale("zh-CN", { reload: false })
    const queryClient = new QueryClient()
    handleMachineAccounts(
      {
        type: "community:machine_accounts",
        machineId: "cm_1",
        snapshot: { revision: 1, pools: [] },
        error: { code: "MACHINE_OFFLINE", message: "offline" },
      },
      { queryClient } as never,
    )
    const entry = queryClient.getQueryData<MachineAccountsCacheEntry>(
      communityKeys.machineAccounts("cm_1"),
    )
    expect(entry?.error).toBe(m.community_machines_accounts_err_machine_offline())
    expect(formatCooldownReset(undefined)).toBeNull()
    expect(formatCooldownReset("not-a-date")).toBeNull()
    const baseMs = Date.parse("2026-12-31T12:00:00.000Z")
    expect(formatCooldownReset("2026-12-31T12:45:00.000Z", baseMs)).toBe(
      m.community_bots_quota_resets_inline_mins({ mins: 45 }),
    )
    setLocale("en", { reload: false })
    expect(formatCooldownReset("2026-12-31T12:45:00.000Z", baseMs)).toBe(
      m.community_bots_quota_resets_inline_mins({ mins: 45 }),
    )
  })
})
