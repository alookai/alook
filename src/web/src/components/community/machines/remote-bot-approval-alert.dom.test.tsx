import * as m from "#paraglide/messages"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import type { MachineSummary } from "@/hooks/community/use-machines"
import type { StartRemoteBotApprovalFn } from "@/hooks/community/use-remote-bot-approval"
import {
  rememberActiveOwnerUserId,
  resetOwnerStubForTest,
  setAccountProtectionEnabled,
  setDesktopRole,
} from "@/lib/owner-auth/egress-stub"
import type { RemoteMachineBotApprovalHandle, RemoteMachineBotApprovalOutcome } from "@/lib/owner-auth/owner-signer"
import { MachineCard } from "./machine-card"

const analyticsMocks = vi.hoisted(() => ({ trackAnalyticsEvent: vi.fn() }))
const toastMocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))

vi.mock("@/lib/analytics-foundation", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/analytics-foundation")>(),
  trackAnalyticsEvent: (...args: unknown[]) => analyticsMocks.trackAnalyticsEvent(...args),
}))
vi.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastMocks.success(...args),
    error: (...args: unknown[]) => toastMocks.error(...args),
  },
}))

const ROOT_KEY_ID = "Rk91a2B3c4D5e6F7g8H9j0"
const OLD_ROOT_KEY_ID = "OldKeyId1234567890abcd"
const ROOT_PUB_KEY = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg"
const VERIFIED_ROOT = { rootKeyId: ROOT_KEY_ID, rootPubKey: ROOT_PUB_KEY } as const
const SAMPLE_COMMAND = "npx --yes @alook/daemon@latest daemon pair-bots --code 482913 --id cm_remote_01"

const REMOTE_MACHINE: MachineSummary = {
  id: "cm_remote_01",
  hostname: "build-linux-01",
  displayName: "build-linux-01",
  platform: "linux",
  arch: "x64",
  osRelease: "6.8.0",
  daemonVersion: "27.1.101",
  status: "online",
  createdAt: "2027-01-01T00:00:00.000Z",
  updatedAt: "2027-01-01T00:00:00.000Z",
  ownerSecurity: {
    ownerSig: true,
    ownerSigEnforced: true,
    ownerMsgSig: true,
    ownerBotCert: true,
    pinnedRootKeyId: ROOT_KEY_ID,
  },
}

function enableMainDesktopProtection() {
  rememberActiveOwnerUserId("u-remote-bot-test")
  setAccountProtectionEnabled("u-remote-bot-test", true)
  setDesktopRole("u-remote-bot-test", "main_computer")
}

function createDeferredApproval(expiresAt = Date.now() + 180_000) {
  let resolve!: (value: RemoteMachineBotApprovalOutcome) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<RemoteMachineBotApprovalOutcome>((res, rej) => {
    resolve = res
    reject = rej
  })
  const cancel = vi.fn()
  const handle: RemoteMachineBotApprovalHandle = {
    requestId: "rbot_test_01",
    machineId: REMOTE_MACHINE.id,
    code: "482913",
    command: SAMPLE_COMMAND,
    expiresAt,
    promise,
    cancel,
  }
  return { handle, resolve, reject, cancel }
}

afterEach(() => {
  vi.useRealTimers()
  analyticsMocks.trackAnalyticsEvent.mockClear()
  toastMocks.success.mockClear()
  toastMocks.error.mockClear()
  act(() => { resetOwnerStubForTest() })
})

describe("RemoteBotApprovalAlert in MachineCard", () => {
  it("enforces strict visibility boundaries and #12 mutual exclusion", () => {
    // 1. Protection disabled -> hidden
    rememberActiveOwnerUserId("u-remote-bot-test")
    setAccountProtectionEnabled("u-remote-bot-test", false)
    const offView = render(
      <MachineCard
        machine={REMOTE_MACHINE}
        verifiedOwnerRoot={VERIFIED_ROOT}
        canApproveRemoteBot
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )
    expect(offView.queryByText(m.community_machines_bot_approve_title())).toBeNull()
    offView.unmount()

    enableMainDesktopProtection()

    // 2. Non-main desktop / web / mobile -> hidden
    const nonMainView = render(
      <MachineCard
        machine={REMOTE_MACHINE}
        verifiedOwnerRoot={VERIFIED_ROOT}
        canApproveRemoteBot={false}
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )
    expect(nonMainView.queryByText(m.community_machines_bot_approve_title())).toBeNull()
    nonMainView.unmount()

    // 3. Offline remote machine (idle) -> hidden
    const offlineView = render(
      <MachineCard
        machine={{ ...REMOTE_MACHINE, status: "offline" }}
        verifiedOwnerRoot={VERIFIED_ROOT}
        canApproveRemoteBot
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )
    expect(offlineView.queryByText(m.community_machines_bot_approve_title())).toBeNull()
    offlineView.unmount()

    // 4. Local main computer itself -> hidden
    const localView = render(
      <MachineCard
        machine={REMOTE_MACHINE}
        verifiedOwnerRoot={VERIFIED_ROOT}
        isLocalMachine
        canApproveRemoteBot
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )
    expect(localView.queryByText(m.community_machines_bot_approve_title())).toBeNull()
    localView.unmount()

    // 5. Already authorized with valid bot cert -> hidden
    const authorizedView = render(
      <MachineCard
        machine={{
          ...REMOTE_MACHINE,
          ownerSecurity: {
            ...REMOTE_MACHINE.ownerSecurity!,
            machineBotCertExpiresAt: Date.now() + 86_400_000,
          },
        }}
        verifiedOwnerRoot={VERIFIED_ROOT}
        canApproveRemoteBot
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )
    expect(authorizedView.queryByText(m.community_machines_bot_approve_title())).toBeNull()
    authorizedView.unmount()

    // 6. Expired bot cert -> shown
    const expiredView = render(
      <MachineCard
        machine={{
          ...REMOTE_MACHINE,
          ownerSecurity: {
            ...REMOTE_MACHINE.ownerSecurity!,
            machineBotCertExpiresAt: Date.now() - 10_000,
          },
        }}
        verifiedOwnerRoot={VERIFIED_ROOT}
        canApproveRemoteBot
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )
    expect(expiredView.getByText(m.community_machines_bot_approve_title())).toBeInTheDocument()
    expiredView.unmount()

    // 7. Pending root verification -> hidden until root mismatch is ruled out
    const pendingRootView = render(
      <MachineCard
        machine={REMOTE_MACHINE}
        verifiedOwnerRoot={null}
        canApproveRemoteBot
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )
    expect(pendingRootView.queryByText(m.community_machines_bot_approve_title())).toBeNull()
    pendingRootView.unmount()

    // 8. #12 root mismatch -> strictly mutually exclusive (only #12 alert, zero bot approval alert)
    const mismatchView = render(
      <MachineCard
        machine={{
          ...REMOTE_MACHINE,
          ownerSecurity: { ...REMOTE_MACHINE.ownerSecurity!, pinnedRootKeyId: OLD_ROOT_KEY_ID },
        }}
        verifiedOwnerRoot={VERIFIED_ROOT}
        canApproveRemoteBot
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )
    expect(mismatchView.getByText(m.community_machines_rebind_title())).toBeInTheDocument()
    expect(mismatchView.queryByText(m.community_machines_bot_approve_title())).toBeNull()
    expect(mismatchView.container.querySelectorAll('[data-slot="alert"]').length).toBe(1)
    mismatchView.unmount()

    // 9. Online unpinned machine (no pinnedRootKeyId) -> hidden (cannot complete bot pairing before root pin)
    const unpinnedView = render(
      <MachineCard
        machine={{
          ...REMOTE_MACHINE,
          ownerSecurity: { ...REMOTE_MACHINE.ownerSecurity!, pinnedRootKeyId: undefined },
        }}
        verifiedOwnerRoot={VERIFIED_ROOT}
        canApproveRemoteBot
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )
    expect(unpinnedView.queryByText(m.community_machines_bot_approve_title())).toBeNull()
    unpinnedView.unmount()
  })

  it("drives in-place waiting command, countdown, copy, wrong-code feedback, approval, and 0-PII WAE telemetry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    vi.setSystemTime(new Date("2027-01-02T10:00:00.000Z"))
    enableMainDesktopProtection()

    const writeText = vi.fn<() => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("denied"))
    const origClip = Object.getOwnPropertyDescriptor(navigator, "clipboard")
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })

    try {
      const deferred = createDeferredApproval(Date.now() + 180_000)
      let triggerWrongCode: ((attemptsLeft: number) => void) | undefined
      const startRemoteBotApproval = vi.fn<StartRemoteBotApprovalFn>(async (input) => {
        triggerWrongCode = input.onWrongCode
        return deferred.handle
      })
      const onBotApproved = vi.fn()

      const view = render(
        <MachineCard
          machine={REMOTE_MACHINE}
          verifiedOwnerRoot={VERIFIED_ROOT}
          canApproveRemoteBot
          onBotApproved={onBotApproved}
          startRemoteBotApproval={startRemoteBotApproval}
          onDelete={() => {}}
          onReconnect={() => {}}
        />,
      )

      fireEvent.click(view.getByRole("button", { name: m.auth_mobile_action_approve() }))
      await act(async () => { await Promise.resolve() })

      expect(startRemoteBotApproval).toHaveBeenCalledWith(expect.objectContaining({
        machineId: REMOTE_MACHINE.id,
        machineLabel: "build-linux-01",
      }))
      const codeEl = view.container.querySelector("code")
      expect(codeEl?.textContent).toBe(SAMPLE_COMMAND)
      expect(view.getByRole("timer")).toHaveTextContent("3:00")
      expect(view.container.querySelectorAll('[data-remote-bot-approval] hr').length).toBe(0)

      // Countdown ticks cleanly
      await act(async () => { vi.advanceTimersByTime(1000) })
      expect(view.getByRole("timer")).toHaveTextContent("2:59")

      // Copy succeeds, then fails on second click
      fireEvent.click(view.getByRole("button", { name: m.common_action_copy() }))
      await act(async () => { await Promise.resolve() })
      expect(writeText).toHaveBeenCalledWith(SAMPLE_COMMAND)
      expect(view.getByRole("button", { name: m.common_state_copied() })).toBeInTheDocument()

      fireEvent.click(view.getByRole("button", { name: m.common_state_copied() }))
      await act(async () => { await Promise.resolve() })
      expect(toastMocks.error).toHaveBeenCalledWith(m.community_messages_copy_failed())

      // Wrong-code callback surfaces inline warning without dropping waiting command
      await act(async () => { triggerWrongCode?.(2) })
      expect(view.getByRole("alert")).toHaveTextContent(m.community_machines_bot_approve_err_wrong_code())
      expect(view.container.querySelector("code")?.textContent).toBe(SAMPLE_COMMAND)

      // Approval completes
      await act(async () => {
        deferred.resolve({
          machineId: REMOTE_MACHINE.id,
          minRevocationRev: 1,
          cert: {} as RemoteMachineBotApprovalOutcome["cert"],
        })
        await Promise.resolve()
      })
      expect(onBotApproved).toHaveBeenCalledOnce()
      expect(toastMocks.success).toHaveBeenCalledWith(
        m.community_machines_bot_approve_toast_ok({ computer: "build-linux-01" }),
      )
      expect(view.getByRole("button", { name: m.auth_mobile_action_approve() })).toBeInTheDocument()

      // Every WAE telemetry event validates cleanly and carries zero PII
      const events = analyticsMocks.trackAnalyticsEvent.mock.calls.map((c) => c[0])
      expect(events).toEqual([
        { kind: "interaction", name: "owner_security.remote_bot_approve_start", surface: "machines", outcome: "ok" },
        { kind: "interaction", name: "owner_security.remote_bot_approve_copy", surface: "machines", outcome: "ok" },
        {
          kind: "interaction",
          name: "owner_security.remote_bot_approve_copy",
          surface: "machines",
          outcome: "error",
          errorCode: "copy_failed",
        },
        { kind: "interaction", name: "owner_security.remote_bot_approve_complete", surface: "machines", outcome: "ok" },
      ])
      for (const evt of events) {
        expect(parseAnalyticsEvent(evt)).not.toBeNull()
        const serialized = JSON.stringify(evt)
        expect(serialized).not.toContain("build-linux-01")
        expect(serialized).not.toContain("cm_remote_01")
        expect(serialized).not.toContain("482913")
      }
    } finally {
      if (origClip) Object.defineProperty(navigator, "clipboard", origClip)
      else Reflect.deleteProperty(navigator, "clipboard")
    }
  })

  it("handles OS prompt cancel, Cancel button, unmount cancel, and silent rejection cleanly", async () => {
    enableMainDesktopProtection()

    // 1. OS TouchID prompt cancelled (returns null) -> returns to idle + cancelled telemetry
    const startCancelOs = vi.fn<StartRemoteBotApprovalFn>(async () => null)
    const view = render(
      <MachineCard
        machine={REMOTE_MACHINE}
        verifiedOwnerRoot={VERIFIED_ROOT}
        canApproveRemoteBot
        startRemoteBotApproval={startCancelOs}
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )
    fireEvent.click(view.getByRole("button", { name: m.auth_mobile_action_approve() }))
    await act(async () => { await Promise.resolve() })
    expect(view.getByRole("button", { name: m.auth_mobile_action_approve() })).toBeInTheDocument()
    expect(analyticsMocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "owner_security.remote_bot_approve_start",
      surface: "machines",
      outcome: "cancelled",
    })

    // 2. User clicks Cancel -> cancels active handle and ignores stale rejection
    const d1 = createDeferredApproval()
    const startFlow = vi.fn<StartRemoteBotApprovalFn>(async () => d1.handle)
    view.rerender(
      <MachineCard
        machine={REMOTE_MACHINE}
        verifiedOwnerRoot={VERIFIED_ROOT}
        canApproveRemoteBot
        startRemoteBotApproval={startFlow}
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )
    fireEvent.click(view.getByRole("button", { name: m.auth_mobile_action_approve() }))
    await act(async () => { await Promise.resolve() })
    fireEvent.click(view.getByRole("button", { name: m.common_action_cancel() }))
    expect(d1.cancel).toHaveBeenCalledOnce()
    expect(view.getByRole("button", { name: m.auth_mobile_action_approve() })).toBeInTheDocument()
    await act(async () => {
      d1.reject(new Error("Remote bot approval cancelled"))
      await Promise.resolve()
    })
    expect(view.queryByRole("alert")).toBeNull()

    // 3. Unmount while waiting cancels active challenge
    const d2 = createDeferredApproval()
    startFlow.mockResolvedValueOnce(d2.handle)
    fireEvent.click(view.getByRole("button", { name: m.auth_mobile_action_approve() }))
    await act(async () => { await Promise.resolve() })
    view.unmount()
    expect(d2.cancel).toHaveBeenCalledOnce()
    d2.handle.promise.catch(() => {})
  })

  it.each([
    {
      name: "machine_unsupported",
      error: new Error("Remote bot approval machine_unsupported"),
      expectedText: () => m.community_machines_bot_approve_err_unsupported(),
      expectedCode: "machine_unsupported",
    },
    {
      name: "machine_offline",
      error: new Error("Remote bot approval machine_offline"),
      expectedText: () => m.community_machines_bot_approve_err_offline(),
      expectedCode: "machine_offline",
    },
    {
      name: "too_many_attempts",
      error: new Error("Too many incorrect pairing codes"),
      expectedText: () => m.community_machines_bot_approve_err_wrong_code(),
      expectedCode: "too_many_attempts",
    },
    {
      name: "expired",
      error: new Error("Remote bot approval timed out"),
      expectedText: () => m.community_machines_bot_approve_err_expired(),
      expectedCode: "expired",
    },
    {
      name: "generic",
      error: new Error("Unexpected bridge failure"),
      expectedText: () => m.community_machines_bot_approve_err_generic(),
      expectedCode: "generic",
    },
  ])("maps $name error to plain language, keeps offline error visible, and allows Try again", async ({
    error,
    expectedText,
    expectedCode,
  }) => {
    enableMainDesktopProtection()
    const d1 = createDeferredApproval()
    const d2 = createDeferredApproval()
    const startFlow = vi.fn<StartRemoteBotApprovalFn>()
      .mockResolvedValueOnce(d1.handle)
      .mockResolvedValueOnce(d2.handle)

    const view = render(
      <MachineCard
        machine={REMOTE_MACHINE}
        verifiedOwnerRoot={VERIFIED_ROOT}
        canApproveRemoteBot
        startRemoteBotApproval={startFlow}
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )

    fireEvent.click(view.getByRole("button", { name: m.auth_mobile_action_approve() }))
    await act(async () => { await Promise.resolve() })
    await act(async () => {
      d1.reject(error)
      await Promise.resolve()
    })

    expect(view.getByRole("alert")).toHaveTextContent(expectedText())
    const errEvent = analyticsMocks.trackAnalyticsEvent.mock.calls.at(-1)?.[0]
    expect(errEvent).toEqual({
      kind: "interaction",
      name: "owner_security.remote_bot_approve_complete",
      surface: "machines",
      outcome: "error",
      errorCode: expectedCode,
    })
    expect(parseAnalyticsEvent(errEvent)).not.toBeNull()

    // Even if the machine status flips offline right after error, the offline notice stays visible
    if (expectedCode === "machine_offline") {
      view.rerender(
        <MachineCard
          machine={{ ...REMOTE_MACHINE, status: "offline" }}
          verifiedOwnerRoot={VERIFIED_ROOT}
          canApproveRemoteBot
          startRemoteBotApproval={startFlow}
          onDelete={() => {}}
          onReconnect={() => {}}
        />,
      )
      expect(view.getByRole("alert")).toHaveTextContent(expectedText())
    }

    // Try again restarts cleanly
    fireEvent.click(view.getByRole("button", { name: m.common_action_try_again() }))
    await act(async () => { await Promise.resolve() })
    expect(view.container.querySelector("code")?.textContent).toBe(SAMPLE_COMMAND)
    view.unmount()
    d2.handle.promise.catch(() => {})
  })

  it("handles synchronous start rejection and silent account-change rejection", async () => {
    enableMainDesktopProtection()
    const startThrow = vi.fn<StartRemoteBotApprovalFn>()
      .mockRejectedValueOnce(new Error("WebSocket is not connected"))
      .mockRejectedValueOnce(new Error("Account session changed"))

    const view = render(
      <MachineCard
        machine={REMOTE_MACHINE}
        verifiedOwnerRoot={VERIFIED_ROOT}
        canApproveRemoteBot
        startRemoteBotApproval={startThrow}
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )

    fireEvent.click(view.getByRole("button", { name: m.auth_mobile_action_approve() }))
    await act(async () => { await Promise.resolve() })
    expect(view.getByRole("alert")).toHaveTextContent(m.community_machines_bot_approve_err_offline())
    expect(analyticsMocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "owner_security.remote_bot_approve_start",
      surface: "machines",
      outcome: "error",
      errorCode: "machine_offline",
    })

    fireEvent.click(view.getByRole("button", { name: m.common_action_try_again() }))
    await act(async () => { await Promise.resolve() })
    expect(view.queryByRole("alert")).toBeNull()
    expect(view.getByRole("button", { name: m.auth_mobile_action_approve() })).toBeInTheDocument()
  })

  it("ignores stale callbacks/settlements and cancels handles resolved after unmount", async () => {
    enableMainDesktopProtection()

    // 1. Handle resolves AFTER unmount -> immediately cancelled, zero state leak
    let resolveStart!: (handle: RemoteMachineBotApprovalHandle | null) => void
    const startSlow = vi.fn<StartRemoteBotApprovalFn>(
      () => new Promise<RemoteMachineBotApprovalHandle | null>((res) => { resolveStart = res }),
    )
    const view1 = render(
      <MachineCard
        machine={REMOTE_MACHINE}
        verifiedOwnerRoot={VERIFIED_ROOT}
        canApproveRemoteBot
        startRemoteBotApproval={startSlow}
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )
    fireEvent.click(view1.getByRole("button", { name: m.auth_mobile_action_approve() }))
    view1.unmount()
    const late = createDeferredApproval()
    await act(async () => {
      resolveStart(late.handle)
      await Promise.resolve()
    })
    expect(late.cancel).toHaveBeenCalledOnce()

    // 2. Start rejects AFTER unmount -> silently ignored
    let rejectStart!: (err: unknown) => void
    const startSlowFail = vi.fn<StartRemoteBotApprovalFn>(
      () => new Promise<RemoteMachineBotApprovalHandle | null>((_res, rej) => { rejectStart = rej }),
    )
    const view2 = render(
      <MachineCard
        machine={REMOTE_MACHINE}
        verifiedOwnerRoot={VERIFIED_ROOT}
        canApproveRemoteBot
        startRemoteBotApproval={startSlowFail}
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )
    fireEvent.click(view2.getByRole("button", { name: m.auth_mobile_action_approve() }))
    view2.unmount()
    await act(async () => {
      rejectStart(new Error("late failure"))
      await Promise.resolve()
    })

    // 3. Active promise rejects silently with "cancelled" -> returns to idle without error
    const silentDeferred = createDeferredApproval()
    let staleWrongCode: ((attemptsLeft: number) => void) | undefined
    const startSilent = vi.fn<StartRemoteBotApprovalFn>(async (input) => {
      staleWrongCode = input.onWrongCode
      return silentDeferred.handle
    })
    const onBotApproved = vi.fn()
    const view3 = render(
      <MachineCard
        machine={REMOTE_MACHINE}
        verifiedOwnerRoot={VERIFIED_ROOT}
        canApproveRemoteBot
        onBotApproved={onBotApproved}
        startRemoteBotApproval={startSilent}
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )
    fireEvent.click(view3.getByRole("button", { name: m.auth_mobile_action_approve() }))
    await act(async () => { await Promise.resolve() })
    await act(async () => {
      silentDeferred.reject(new Error("Remote bot approval cancelled"))
      await Promise.resolve()
    })
    expect(view3.queryByRole("alert")).toBeNull()
    expect(view3.getByRole("button", { name: m.auth_mobile_action_approve() })).toBeInTheDocument()

    // 4. Stale resolve & stale onWrongCode after user cancels are ignored
    const staleDeferred = createDeferredApproval()
    startSilent.mockResolvedValueOnce(staleDeferred.handle)
    fireEvent.click(view3.getByRole("button", { name: m.auth_mobile_action_approve() }))
    await act(async () => { await Promise.resolve() })
    fireEvent.click(view3.getByRole("button", { name: m.common_action_cancel() }))
    await act(async () => {
      staleWrongCode?.(1)
      staleDeferred.resolve({
        machineId: REMOTE_MACHINE.id,
        minRevocationRev: 1,
        cert: {} as RemoteMachineBotApprovalOutcome["cert"],
      })
      await Promise.resolve()
    })
    expect(onBotApproved).not.toHaveBeenCalled()
    expect(view3.queryByRole("alert")).toBeNull()
  })

  it("resets waiting and error state to idle when eligibility flips active true -> false -> true without remount", async () => {
    enableMainDesktopProtection()
    const d1 = createDeferredApproval()
    const d2 = createDeferredApproval()
    const startFlow = vi.fn<StartRemoteBotApprovalFn>()
      .mockResolvedValueOnce(d1.handle)
      .mockResolvedValueOnce(d2.handle)

    const renderCard = (overrides: { canApproveRemoteBot?: boolean; hasCert?: boolean } = {}) => (
      <MachineCard
        machine={{
          ...REMOTE_MACHINE,
          ownerSecurity: {
            ...REMOTE_MACHINE.ownerSecurity!,
            ...(overrides.hasCert ? { machineBotCertExpiresAt: Date.now() + 86_400_000 } : {}),
          },
        }}
        verifiedOwnerRoot={VERIFIED_ROOT}
        canApproveRemoteBot={overrides.canApproveRemoteBot ?? true}
        startRemoteBotApproval={startFlow}
        onDelete={() => {}}
        onReconnect={() => {}}
      />
    )

    // 1. Waiting -> active=false cancels handle & clears waiting -> active=true resumes at clean idle
    const view = render(renderCard())
    fireEvent.click(view.getByRole("button", { name: m.auth_mobile_action_approve() }))
    await act(async () => { await Promise.resolve() })
    expect(view.container.querySelector("code")?.textContent).toBe(SAMPLE_COMMAND)

    view.rerender(renderCard({ hasCert: true }))
    expect(d1.cancel).toHaveBeenCalledOnce()
    expect(view.queryByText(m.community_machines_bot_approve_title())).toBeNull()

    view.rerender(renderCard({ hasCert: false }))
    expect(view.container.querySelector("code")).toBeNull()
    expect(view.getByRole("button", { name: m.auth_mobile_action_approve() })).toBeInTheDocument()

    // 2. Error -> active=false clears stale error -> active=true resumes at clean idle
    fireEvent.click(view.getByRole("button", { name: m.auth_mobile_action_approve() }))
    await act(async () => { await Promise.resolve() })
    await act(async () => {
      d2.reject(new Error("Remote bot approval machine_unsupported"))
      await Promise.resolve()
    })
    expect(view.getByRole("alert")).toHaveTextContent(m.community_machines_bot_approve_err_unsupported())

    view.rerender(renderCard({ canApproveRemoteBot: false }))
    expect(view.queryByRole("alert")).toBeNull()

    view.rerender(renderCard({ canApproveRemoteBot: true }))
    expect(view.queryByRole("alert")).toBeNull()
    expect(view.getByRole("button", { name: m.auth_mobile_action_approve() })).toBeInTheDocument()
    view.unmount()
  })
})
