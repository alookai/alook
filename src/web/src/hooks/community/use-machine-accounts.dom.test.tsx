import { createElement, type PropsWithChildren } from "react"
import { QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  MACHINE_ACCOUNTS_CAPABILITY,
  MACHINE_ACCOUNTS_REACTIVE_CAPABILITY,
  WS_EVENTS,
  type CommunityMachineAccounts,
  type MachineAccountsSnapshot,
} from "@alook/shared"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { shouldDehydrateCommunityQuery } from "@/lib/query-persister"
import {
  formatCooldownReset,
  formatLoginFlowError,
  formatMachineAccountsError,
  handleMachineAccounts,
  type MachineAccountsCacheEntry,
} from "@/lib/community/ws/machine-accounts-events"
import type { PresenceMachineEventContext } from "@/lib/community/ws/handler-context"
import { hasMachineAccountsCapability, hasReactiveAccountsCapability, useMachineAccounts } from "./use-machine-accounts"
import type { MachineWithOptionalCapabilities } from "@/lib/community/bots/runtime-updates"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
}))

vi.mock("sonner", () => ({
  toast: { error: (...args: unknown[]) => mocks.toastError(...args) },
}))

const apiFetch = mocks.apiFetch

const MACHINE: MachineWithOptionalCapabilities = {
  id: "m1",
  hostname: "mbp.local",
  displayName: "Work MacBook",
  platform: "darwin",
  arch: "arm64",
  osRelease: "24.2.0",
  daemonVersion: "0.1.110",
  status: "online",
  lastSeenAt: "2026-12-22T06:00:00Z",
  capabilities: [MACHINE_ACCOUNTS_CAPABILITY, MACHINE_ACCOUNTS_REACTIVE_CAPABILITY],
  availableRuntimes: [
    { id: "claude", version: "1.0.5", status: "healthy" },
    { id: "codex-cli", version: "0.130.0", status: "healthy" },
    { id: "codex-app", version: "0.130.0", status: "healthy" },
    { id: "agy", version: "1.5.18", status: "healthy" },
  ],
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-22T06:00:00Z",
}

const SNAPSHOT_REV_2: MachineAccountsSnapshot = {
  revision: 2,
  pools: [
    {
      poolId: "claude",
      activeAccountId: null,
      autoSwitchEnabled: true,
      switchThresholdPercent: 5,
      accounts: [
        { id: "default", label: "Default", isDefault: true, order: 0, status: "ready" },
        { id: "acc-work", label: "Work", isDefault: false, order: 1, status: "ready" },
      ],
      loginFlow: {
        flowId: "flow-1",
        status: "awaiting_code",
        verificationUrl: "https://claude.ai/oauth/authorize",
      },
    },
    {
      poolId: "codex",
      activeAccountId: "codex-1",
      autoSwitchEnabled: false,
      switchThresholdPercent: 10,
      accounts: [
        { id: "default", label: "Default", isDefault: true, order: 0, status: "ready" },
        { id: "codex-1", label: "Team", isDefault: false, order: 1, status: "auth_required" },
      ],
    },
  ],
}

function makeWrapper(client: QueryClient) {
  return function Wrapper({ children }: PropsWithChildren) {
    return createElement(CommunityTestProvider, { client }, children)
  }
}

describe("useMachineAccounts & handleMachineAccounts", () => {
  beforeEach(() => {
    apiFetch.mockReset()
    mocks.toastError.mockReset()
  })

  it("issues ZERO HTTP requests on cold mount and maps codex-cli/codex-app to the shared codex pool", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData<MachineAccountsCacheEntry>(communityKeys.machineAccounts("m1"), {
      snapshot: SNAPSHOT_REV_2,
    })

    const { result } = renderHook(() => useMachineAccounts(MACHINE), {
      wrapper: makeWrapper(client),
    })

    await new Promise((r) => setTimeout(r, 20))
    expect(apiFetch).not.toHaveBeenCalled()
    expect(hasMachineAccountsCapability(undefined)).toBe(true)
    expect(hasMachineAccountsCapability([MACHINE_ACCOUNTS_CAPABILITY])).toBe(true)
    expect(hasMachineAccountsCapability([])).toBe(false)
    expect(hasReactiveAccountsCapability(undefined)).toBe(true)
    expect(hasReactiveAccountsCapability([MACHINE_ACCOUNTS_CAPABILITY])).toBe(false)
    expect(hasReactiveAccountsCapability([MACHINE_ACCOUNTS_CAPABILITY, MACHINE_ACCOUNTS_REACTIVE_CAPABILITY])).toBe(true)
    expect(result.current.getPool("codex-cli")).toEqual(result.current.getPool("codex-app"))
    expect(result.current.getPoolActions("devin")).toBeDefined()
    expect(result.current.getPoolActions("opencode")).toBeDefined()
    expect(result.current.getPool("cursor")).toBeUndefined()
    expect(result.current.getPoolActions("cursor")).toBeUndefined()
    // Snapshot with only claude+codex (missing devin) flags DAEMON_UPDATE_REQUIRED on devin without firing HTTP
    expect(result.current.getPoolUnavailableNotice("devin")).toBe("Update Alook on this machine to manage accounts.")
    expect(await result.current.getPoolActions("devin")!.onStartLogin!()).toBe(false)
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it("handles WS pushes: preserves pendingRequestId on unsolicited push, ignores stale revisions & late unrelated errors, and allows rewind only on list", () => {
    const client = new QueryClient()
    const ctx = { queryClient: client } as PresenceMachineEventContext
    const key = communityKeys.machineAccounts("m1")

    client.setQueryData<MachineAccountsCacheEntry>(key, {
      snapshot: SNAPSHOT_REV_2,
      pendingRequestId: "req-1",
      pendingOperation: "switch",
    })

    // Unsolicited push (no requestId) during pending op MUST keep pendingRequestId intact.
    const unsolicited: CommunityMachineAccounts = {
      type: WS_EVENTS.MACHINE_ACCOUNTS,
      machineId: "m1",
      snapshot: { ...SNAPSHOT_REV_2, revision: 3 },
      event: { kind: "login_progress", poolId: "claude" },
    }
    handleMachineAccounts(unsolicited, ctx)
    expect(client.getQueryData<MachineAccountsCacheEntry>(key)?.pendingRequestId).toBe("req-1")
    expect(client.getQueryData<MachineAccountsCacheEntry>(key)?.snapshot?.revision).toBe(3)
    expect(client.getQueryData<MachineAccountsCacheEntry>(key)?.lastEvent?.kind).toBe("login_progress")

    // Late unrelated requestId error MUST NOT clobber current state or clear pendingRequestId.
    handleMachineAccounts(
      {
        type: WS_EVENTS.MACHINE_ACCOUNTS,
        machineId: "m1",
        requestId: "req-old",
        snapshot: { revision: 1, pools: [] },
        error: { code: "ACCOUNTS_CONFLICT", message: "stale" },
      },
      ctx,
    )
    const afterLate = client.getQueryData<MachineAccountsCacheEntry>(key)
    expect(afterLate?.pendingRequestId).toBe("req-1")
    expect(afterLate?.error).toBeUndefined()
    expect(afterLate?.snapshot?.revision).toBe(3)

    // Matching non-list response with lower revision MUST NOT rewind snapshot.
    handleMachineAccounts(
      {
        type: WS_EVENTS.MACHINE_ACCOUNTS,
        machineId: "m1",
        requestId: "req-1",
        snapshot: { revision: 1, pools: [] },
      },
      ctx,
    )
    expect(client.getQueryData<MachineAccountsCacheEntry>(key)?.pendingRequestId).toBeUndefined()
    expect(client.getQueryData<MachineAccountsCacheEntry>(key)?.snapshot?.revision).toBe(3)

    // Explicit `list` response MAY rewind revision (daemon restart recovery).
    client.setQueryData<MachineAccountsCacheEntry>(key, {
      snapshot: { ...SNAPSHOT_REV_2, revision: 5 },
      pendingRequestId: "req-list",
      pendingOperation: "list",
    })
    handleMachineAccounts(
      {
        type: WS_EVENTS.MACHINE_ACCOUNTS,
        machineId: "m1",
        requestId: "req-list",
        snapshot: { revision: 1, pools: [] },
      },
      ctx,
    )
    expect(client.getQueryData<MachineAccountsCacheEntry>(key)?.snapshot?.revision).toBe(1)

    expect(
      shouldDehydrateCommunityQuery({
        queryKey: key,
        state: { status: "success", data: client.getQueryData(key) },
      }),
    ).toBe(false)
  })

  it("dispatches all 9 protocol operations including re-auth accountId and expectedRevision", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData<MachineAccountsCacheEntry>(communityKeys.machineAccounts("m1"), {
      snapshot: SNAPSHOT_REV_2,
    })

    const dispatchedOps: unknown[] = []
    apiFetch.mockImplementation(async (url: string, init: { body: string }) => {
      expect(url).toBe("/api/community/machines/m1/accounts")
      const parsed = JSON.parse(init.body) as { requestId: string; operation: unknown }
      dispatchedOps.push(parsed.operation)
      queueMicrotask(() => {
        handleMachineAccounts(
          {
            type: WS_EVENTS.MACHINE_ACCOUNTS,
            machineId: "m1",
            requestId: parsed.requestId,
            snapshot: { ...SNAPSHOT_REV_2, revision: 3 },
          },
          { queryClient: client } as PresenceMachineEventContext,
        )
      })
      return { dispatched: true, requestId: parsed.requestId }
    })

    const { result } = renderHook(() => useMachineAccounts(MACHINE), {
      wrapper: makeWrapper(client),
    })
    const actions = result.current.getPoolActions("claude")!

    await act(async () => {
      expect(await result.current.refresh(true)).toBe(true)
      expect(await actions.onSwitchAccount?.("acc-work")).toBe(true)
      expect(await actions.onSwitchAccount?.("default")).toBe(true)
      expect(await actions.onSetAutoSwitch?.(true, 10)).toBe(true)
      expect(await actions.onReorderAccount?.("acc-work", "up")).toBe(true)
      expect(await actions.onReorderAccount?.("default", "up")).toBe(false)
      expect(await actions.onRenameAccount?.("acc-work", "Work Primary")).toBe(true)
      expect(await actions.onRemoveAccount?.("acc-work")).toBe(true)
      expect(await actions.onStartLogin?.()).toBe(true)
      expect(await actions.onStartLogin?.("default")).toBe(true)
      expect(await actions.onStartLogin?.("acc-work")).toBe(true)
      expect(await actions.onSubmitLoginCode?.("flow-1", "CODE-123")).toBe(true)
      expect(await actions.onCancelLogin?.()).toBe(true)
    })

    expect(dispatchedOps).toEqual([
      { type: "list", refreshQuota: true },
      { type: "switch", poolId: "claude", accountId: "acc-work", expectedRevision: 3 },
      { type: "switch", poolId: "claude", accountId: null, expectedRevision: 3 },
      { type: "set_policy", poolId: "claude", autoSwitchEnabled: true, switchThresholdPercent: 10, expectedRevision: 3 },
      { type: "reorder", poolId: "claude", accountIds: ["acc-work", "default"], expectedRevision: 3 },
      { type: "rename", poolId: "claude", accountId: "acc-work", label: "Work Primary", expectedRevision: 3 },
      { type: "remove", poolId: "claude", accountId: "acc-work", expectedRevision: 3 },
      { type: "login_start", poolId: "claude" },
      { type: "login_start", poolId: "claude" },
      { type: "login_start", poolId: "claude", accountId: "acc-work" },
      { type: "login_submit_code", poolId: "claude", flowId: "flow-1", code: "CODE-123" },
      { type: "login_cancel", poolId: "claude", flowId: "flow-1" },
    ])
  })

  it("keeps transient errors out of unavailableNotice, resolves preempted ops as false, and handles timeouts/disconnect/preview cleanly", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData<MachineAccountsCacheEntry>(communityKeys.machineAccounts("m1"), {
      snapshot: SNAPSHOT_REV_2,
    })

    const requestIds: string[] = []
    apiFetch.mockImplementation(async (_url: string, init: { body: string }) => {
      const parsed = JSON.parse(init.body) as { requestId: string }
      requestIds.push(parsed.requestId)
      return { dispatched: true, requestId: parsed.requestId }
    })

    const { result, rerender } = renderHook(
      ({ machine, preview }: { machine: MachineWithOptionalCapabilities; preview?: boolean }) =>
        useMachineAccounts(machine, { preview }),
      { initialProps: { machine: MACHINE, preview: false }, wrapper: makeWrapper(client) },
    )
    const actions = result.current.getPoolActions("claude")!

    // Start op 1; unsolicited WS push arrives mid-flight -> op 1 stays pending!
    let firstOp!: Promise<boolean>
    act(() => {
      firstOp = actions.onStartLogin?.() as Promise<boolean>
    })
    await waitFor(() => expect(requestIds).toHaveLength(1))

    act(() => {
      handleMachineAccounts(
        {
          type: WS_EVENTS.MACHINE_ACCOUNTS,
          machineId: "m1",
          snapshot: { ...SNAPSHOT_REV_2, revision: 3 },
          event: { kind: "login_progress", poolId: "claude" },
        },
        { queryClient: client } as PresenceMachineEventContext,
      )
    })
    expect(result.current.busy).toBe(true)

    // Preempting with login_cancel resolves firstOp as false (NOT true) and lets cancel complete.
    let cancelOp!: Promise<boolean>
    act(() => {
      cancelOp = actions.onCancelLogin?.("flow-1") as Promise<boolean>
    })
    await waitFor(() => expect(requestIds).toHaveLength(2))
    expect(await firstOp).toBe(false)

    // Settle cancelOp with a transient error -> error is set, unavailableNotice stays undefined!
    await act(async () => {
      handleMachineAccounts(
        {
          type: WS_EVENTS.MACHINE_ACCOUNTS,
          machineId: "m1",
          requestId: requestIds[1],
          snapshot: { ...SNAPSHOT_REV_2, revision: 3 },
          error: { code: "ACCOUNTS_CONFLICT", message: "conflict" },
        },
        { queryClient: client } as PresenceMachineEventContext,
      )
      expect(await cancelOp).toBe(false)
    })
    await waitFor(() => expect(result.current.errorCode).toBe("ACCOUNTS_CONFLICT"))
    expect(result.current.error).toBe(formatMachineAccountsError("ACCOUNTS_CONFLICT"))
    expect(result.current.unavailableNotice).toBeUndefined()

    // Structural WS disconnect sets unavailableNotice and blocks dispatch.
    const ws = getCommunityDbRegistry(client)!.runtime.ws
    act(() => ws.setState((s) => ({ ...s, connectionStatus: "reconnecting" })))
    await waitFor(() => expect(result.current.unavailableNotice).toMatch(/Connection lost/))
    await act(async () => {
      expect(await result.current.refresh(false)).toBe(false)
    })

    // Preview mode suppresses WS disconnect notice and no-ops dispatch.
    rerender({ machine: MACHINE, preview: true })
    expect(result.current.unavailableNotice).toBeUndefined()
    await act(async () => {
      expect(await result.current.refresh(false)).toBe(false)
    })

    // Offline machine & capability-missing machine set structural unavailableNotice.
    rerender({ machine: { ...MACHINE, status: "offline" }, preview: false })
    expect(result.current.unavailableNotice).toBe(formatMachineAccountsError("MACHINE_OFFLINE"))
    await act(async () => {
      expect(await result.current.refresh(false, true)).toBe(false)
    })

    rerender({ machine: { ...MACHINE, capabilities: [] }, preview: false })
    expect(result.current.unavailableNotice).toBe(formatMachineAccountsError("DAEMON_UPDATE_REQUIRED"))
    await act(async () => {
      expect(await result.current.refresh(false, true)).toBe(false)
    })
  })

  it("maps structured API errors, HTTP statuses, 45s timeouts, and sanitizes raw loginFlow.error strings", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { result, unmount } = renderHook(() => useMachineAccounts(MACHINE), {
      wrapper: makeWrapper(client),
    })

    // Structured error code on Error message (use-bot-pii style)
    apiFetch.mockRejectedValueOnce(new Error("RATE_LIMITED"))
    await act(async () => {
      expect(await result.current.refresh(false)).toBe(false)
    })
    await waitFor(() => expect(result.current.errorCode).toBe("RATE_LIMITED"))
    expect(result.current.unavailableNotice).toBeUndefined()

    // 409 DAEMON_UPDATE_REQUIRED (structured code) transitions into structural unavailableNotice
    apiFetch.mockRejectedValueOnce(new ApiError("DAEMON_UPDATE_REQUIRED", 409))
    await act(async () => {
      expect(await result.current.refresh(false, true)).toBe(false)
    })
    await waitFor(() => expect(result.current.errorCode).toBe("DAEMON_UPDATE_REQUIRED"))
    expect(result.current.unavailableNotice).toBe(formatMachineAccountsError("DAEMON_UPDATE_REQUIRED"))

    // 503 maps to ACCOUNTS_UNAVAILABLE without locking controls
    apiFetch.mockRejectedValueOnce(new ApiError("unavailable", 503))
    await act(async () => {
      expect(await result.current.refresh(false, true)).toBe(false)
    })
    await waitFor(() => expect(result.current.errorCode).toBe("ACCOUNTS_UNAVAILABLE"))
    expect(result.current.unavailableNotice).toBeUndefined()

    // 45s timeout sets recoverable error without locking unavailableNotice
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    try {
      apiFetch.mockImplementationOnce(() => new Promise(() => {}))
      let timedOut!: Promise<boolean>
      act(() => {
        timedOut = result.current.refresh(false, true)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(45_001)
        expect(await timedOut).toBe(false)
      })
      expect(result.current.error).toMatch(/timed out/i)
      expect(result.current.unavailableNotice).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }

    // Raw daemon/CLI prose in loginFlow.error is NEVER surfaced verbatim; known codes are mapped.
    expect(formatLoginFlowError("LOGIN_CODE_INVALID")).toBe(formatMachineAccountsError("LOGIN_CODE_INVALID"))
    expect(formatLoginFlowError("ENOENT /Users/secret/.alook/accounts/claude")).toBe("Sign-in didn't finish. Try again.")
    expect(formatLoginFlowError(undefined)).toBeNull()
    expect(formatCooldownReset(undefined)).toBeNull()
    expect(formatCooldownReset("not-a-date")).toBeNull()
    expect(formatCooldownReset(new Date(Date.now() + 15 * 60_000).toISOString())).toMatch(/^resets in \d+m$/)

    // Unmount during pending request cleans up without unhandled rejections.
    apiFetch.mockImplementationOnce(() => new Promise(() => {}))
    let aborted!: Promise<boolean>
    act(() => {
      aborted = result.current.refresh(false, true)
    })
    unmount()
    expect(await aborted).toBe(false)
  })

  it("ignores late HTTP rejections after WS settlement and resolves false if cache is removed mid-flight", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const key = communityKeys.machineAccounts("m1")
    client.setQueryData<MachineAccountsCacheEntry>(key, { snapshot: SNAPSHOT_REV_2 })

    let rejectHttp!: (err: Error) => void
    let capturedRequestId = ""
    apiFetch.mockImplementationOnce((_url: string, init: { body: string }) => {
      capturedRequestId = (JSON.parse(init.body) as { requestId: string }).requestId
      return new Promise((_, reject) => { rejectHttp = reject })
    })

    const { result } = renderHook(() => useMachineAccounts(MACHINE), { wrapper: makeWrapper(client) })

    let op!: Promise<boolean>
    act(() => { op = result.current.refresh(false) })
    await waitFor(() => expect(capturedRequestId).not.toBe(""))

    // WS response settles first -> op resolves true; subsequent late HTTP rejection MUST NOT toast or overwrite cache!
    await act(async () => {
      handleMachineAccounts(
        { type: WS_EVENTS.MACHINE_ACCOUNTS, machineId: "m1", requestId: capturedRequestId, snapshot: { ...SNAPSHOT_REV_2, revision: 9 } },
        { queryClient: client } as PresenceMachineEventContext,
      )
      expect(await op).toBe(true)
    })
    mocks.toastError.mockReset()
    await act(async () => {
      rejectHttp(new ApiError("ACCOUNTS_UNAVAILABLE", 503))
      await Promise.resolve()
    })
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(result.current.error).toBeUndefined()
    await waitFor(() => expect(result.current.snapshot?.revision).toBe(9))

    // Removing the machine cache mid-flight (handleMachineRemoved) resolves pending RPC as false (never true).
    apiFetch.mockImplementationOnce(() => new Promise(() => {}))
    let removedOp!: Promise<boolean>
    act(() => { removedOp = result.current.refresh(false, true) })
    await waitFor(() => expect(client.getQueryData<MachineAccountsCacheEntry>(key)?.pendingRequestId).toBeTruthy())
    await act(async () => {
      client.removeQueries({ queryKey: key, exact: true })
      expect(await removedOp).toBe(false)
    })
  })

  it("scopes reactive-only 409 DAEMON_UPDATE_REQUIRED to reactive pools without disabling claude/codex/agy", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const noCapsMachine: MachineWithOptionalCapabilities = { ...MACHINE, capabilities: undefined }
    const upgradeErr = Object.assign(new ApiError("Update Alook", 409), { code: "DAEMON_UPDATE_REQUIRED" })
    apiFetch.mockRejectedValueOnce(upgradeErr)

    const { result } = renderHook(() => useMachineAccounts(noCapsMachine), { wrapper: makeWrapper(client) })
    await act(async () => {
      expect(await result.current.getPoolActions("devin")!.onStartLogin!()).toBe(false)
    })

    await waitFor(() =>
      expect(result.current.getPoolUnavailableNotice("devin")).toBe("Update Alook on this machine to manage accounts."),
    )
    expect(result.current.unavailableNotice).toBeUndefined()
    expect(result.current.getPoolUnavailableNotice("claude")).toBeUndefined()
    expect(result.current.getPoolUnavailableNotice("opencode")).toBe("Update Alook on this machine to manage accounts.")
    expect(mocks.toastError).toHaveBeenCalledWith("Update Alook on this machine to manage accounts.")

    // Subsequent reactive dispatch short-circuits locally without another HTTP round-trip
    apiFetch.mockReset()
    await act(async () => {
      expect(await result.current.getPoolActions("opencode")!.onStartLogin!()).toBe(false)
    })
    expect(apiFetch).not.toHaveBeenCalled()
  })
})
