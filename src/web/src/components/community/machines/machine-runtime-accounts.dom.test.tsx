import { QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  MACHINE_ACCOUNTS_CAPABILITY,
  MACHINE_ACCOUNTS_REACTIVE_CAPABILITY,
  WS_EVENTS,
  type MachineAccountPoolState,
  type MachineAccountsSnapshot,
  type ProviderQuotaObservation,
} from "@alook/shared"
import { act, fireEvent, render, screen, setupUser, waitFor, within } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { communityKeys } from "@/lib/query-keys"
import { tid } from "@/lib/community/testids"
import {
  handleMachineAccounts,
  type MachineAccountsCacheEntry,
} from "@/lib/community/ws/machine-accounts-events"
import type { PresenceMachineEventContext } from "@/lib/community/ws/handler-context"
import type { MachineWithOptionalCapabilities } from "@/lib/community/bots/runtime-updates"
import { MachineCard } from "./machine-card"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  isMobile: false,
  handleExternalLink: vi.fn(),
}))

vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
}))

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mocks.isMobile,
}))

vi.mock("@/components/community/messages/markdown/message-external-link", () => ({
  handleMessageExternalLinkClick: (...args: unknown[]) => mocks.handleExternalLink(...args),
}))

function quota(remainingPct: number, resetMins = 121, planName?: string): ProviderQuotaObservation {
  return {
    status: "available",
    sourceEpoch: `epoch-${remainingPct}`,
    ...(planName ? { planName } : {}),
    freshForSeconds: 300,
    limits: [{
      bucket: {
        product: { kind: "reported", id: "claude", displayName: "Claude" },
        model: { kind: "not_applicable" },
        window: { kind: "rolling", durationSeconds: 18_000, displayName: "5h limit" },
        limitId: "five-hour",
      },
      usedPercent: 100 - remainingPct,
      resetsAt: new Date(Date.now() + resetMins * 60_000).toISOString(),
    }],
  }
}

const BASE_MACHINE: MachineWithOptionalCapabilities = {
  id: "m1",
  hostname: "work-mbp.local",
  displayName: "Work MacBook",
  platform: "darwin",
  arch: "arm64",
  osRelease: "24.2.0",
  daemonVersion: "0.1.110",
  status: "online",
  lastSeenAt: "2026-12-22T06:00:00Z",
  capabilities: [MACHINE_ACCOUNTS_CAPABILITY, MACHINE_ACCOUNTS_REACTIVE_CAPABILITY],
  availableRuntimes: [
    { id: "claude", version: "1.0.5", status: "healthy", installMethod: "native", updateCapability: "supported" },
    { id: "codex-cli", version: "0.130.0", status: "healthy", installMethod: "npm", updateCapability: "supported" },
    { id: "codex-app", version: "0.130.0", status: "healthy", installMethod: "app_managed", updateCapability: "app_managed" },
    { id: "agy", version: "1.5.18", status: "healthy", installMethod: "native", updateCapability: "manual" },
  ],
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-22T06:00:00Z",
}

const SINGLE_SNAPSHOT: MachineAccountsSnapshot = {
  revision: 1,
  pools: [{
    poolId: "claude",
    activeAccountId: null,
    autoSwitchEnabled: false,
    switchThresholdPercent: 5,
    accounts: [{ id: "default", label: "Default", isDefault: true, order: 0, status: "ready", quota: quota(74) }],
  }],
}

const MULTI_SNAPSHOT: MachineAccountsSnapshot = {
  revision: 4,
  pools: [{
    poolId: "claude",
    activeAccountId: null,
    autoSwitchEnabled: true,
    switchThresholdPercent: 5,
    accounts: [
      { id: "default", label: "Default", isDefault: true, order: 0, status: "ready", quota: quota(3, 35) },
      { id: "work", label: "Work", isDefault: false, order: 1, status: "ready", quota: quota(20, 241), cooldownUntil: new Date(Date.now() + 600_000).toISOString() },
      { id: "personal", label: "Personal", isDefault: false, order: 2, status: "auth_required" },
      { id: "signing", label: "Signing", isDefault: false, order: 3, status: "logging_in" },
      { id: "broken", label: "Broken", isDefault: false, order: 4, status: "error" },
      { id: "noquota", label: "NoQuota", isDefault: false, order: 5, status: "ready" },
    ],
  }],
}

const BANNED_INTERNAL_WORDS = [
  /\bbackend\b/i,
  /\bruntimeId\b/,
  /\bCODEX_HOME\b/,
  /\bCLAUDE_CONFIG_DIR\b/,
  /\bprofile\b/i,
  /\bdaemon\b/i,
  /\bsourceEpoch\b/,
  /\bexpectedRevision\b/,
]

function renderWithClient(
  machine: MachineWithOptionalCapabilities,
  entry?: MachineAccountsCacheEntry,
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  if (entry) {
    client.setQueryData<MachineAccountsCacheEntry>(communityKeys.machineAccounts(machine.id), entry)
  }
  const view = render(
    <CommunityTestProvider client={client}>
      <MachineCard machine={machine} onDelete={() => {}} onReconnect={() => {}} />
    </CommunityTestProvider>,
  )
  return { ...view, client }
}

function wireAutoAck(client: QueryClient, snapshot: MachineAccountsSnapshot) {
  const ops: unknown[] = []
  mocks.apiFetch.mockImplementation(async (_url: string, init: { body: string }) => {
    const parsed = JSON.parse(init.body) as { requestId: string; operation: unknown }
    ops.push(parsed.operation)
    queueMicrotask(() => {
      handleMachineAccounts(
        { type: WS_EVENTS.MACHINE_ACCOUNTS, machineId: "m1", requestId: parsed.requestId, snapshot },
        { queryClient: client } as PresenceMachineEventContext,
      )
    })
    return { dispatched: true, requestId: parsed.requestId }
  })
  return ops
}

describe("Machine multi-account progressive disclosure and end-to-end interactions", () => {
  beforeEach(() => {
    mocks.apiFetch.mockReset()
    mocks.handleExternalLink.mockReset()
    mocks.isMobile = false
  })

  it("hides multi-account UI on single-account chips/popovers, deduplicates Codex tabs, and shows Refresh on single-runtime machines", async () => {
    const { client, ...view } = renderWithClient(BASE_MACHINE, { snapshot: SINGLE_SNAPSHOT })
    const ops = wireAutoAck(client, SINGLE_SNAPSHOT)

    // Zero cold-start HTTP requests on mount.
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    const chip = view.getByTestId(tid.machineRuntimeChip("m1", "claude"))
    expect(chip.querySelector('[data-slot="runtime-account-count"]')).toBeNull()
    expect(chip.querySelector('[data-slot="runtime-account-dot"]')).toBeNull()

    fireEvent.click(chip)
    const popover = await view.findByTestId(tid.machineRuntimePopover("m1", "claude"))
    expect(popover).toHaveTextContent("v1.0.5")
    expect(popover).not.toHaveTextContent("Auto-switch")
    expect(popover).not.toHaveTextContent("Add account")
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    fireEvent.click(chip)

    // Overflow menu reveals Manage accounts… -> fires on-demand list (refreshQuota: false).
    fireEvent.click(view.getByTestId(tid.machineActions("m1")))
    fireEvent.click(await view.findByTestId(tid.machineManageAccounts("m1")))
    await waitFor(() => expect(ops).toEqual([{ type: "list", refreshQuota: false }]))

    const dialog = await view.findByTestId(tid.machineManageAccountsDialog("m1"))
    // Dual Codex runtimes (codex-cli + codex-app) deduplicate to ONE Codex tab!
    const tabs = screen.getAllByRole("tab")
    expect(tabs.map((t) => t.textContent)).toEqual(["Claude", "Codex", "Antigravity"])
    // Switching tabs updates active runtime panel & Add account dispatches login_start for that pool.
    fireEvent.click(tabs[1]!)
    const addBtn = await screen.findByTestId(tid.machineRuntimeAddAccount("m1", "codex-cli"))
    fireEvent.click(addBtn)
    await waitFor(() => expect(ops.at(-1)).toEqual({ type: "login_start", poolId: "codex" }))
    expect(dialog).toHaveTextContent("Stored only on this machine")
    for (const pattern of BANNED_INTERNAL_WORDS) {
      expect(dialog.textContent).not.toMatch(pattern)
    }

    // Single-account state keeps the recessed account well clean (no "Active" pill, no priority ranks).
    const accountsWell = dialog.querySelector('[role="radiogroup"][data-slot="invite-link-well"]')
    expect(accountsWell).not.toBeNull()
    expect(dialog).not.toHaveTextContent("Active")
    expect(dialog).not.toHaveTextContent("#1")
    // Refresh quotas button lives in the Accounts section header and sends refreshQuota: true.
    fireEvent.click(screen.getByRole("button", { name: "Refresh quotas" }))
    await waitFor(() => expect(ops.at(-1)).toEqual({ type: "list", refreshQuota: true }))

    view.unmount()

    // Single-runtime machine STILL shows Refresh quotas button!
    const singleRuntimeMachine: MachineWithOptionalCapabilities = {
      ...BASE_MACHINE,
      availableRuntimes: [{ id: "claude", version: "1.0.5", status: "healthy" }],
    }
    const singleView = renderWithClient(singleRuntimeMachine, { snapshot: SINGLE_SNAPSHOT })
    wireAutoAck(singleView.client, SINGLE_SNAPSHOT)
    fireEvent.click(singleView.getByTestId(tid.machineActions("m1")))
    fireEvent.click(await singleView.findByTestId(tid.machineManageAccounts("m1")))
    await singleView.findByTestId(tid.machineManageAccountsDialog("m1"))
    expect(screen.queryAllByRole("tab")).toHaveLength(0)
    expect(screen.getByRole("button", { name: "Refresh quotas" })).toBeInTheDocument()
  })

  it("activates multi-account quick-switcher, renders all account statuses, dispatches re-auth accountId, and NEVER locks controls on transient errors", async () => {
    const { client, ...view } = renderWithClient(BASE_MACHINE, {
      snapshot: MULTI_SNAPSHOT,
    })
    const ops: unknown[] = []
    mocks.apiFetch.mockImplementation(async (_url: string, init: { body: string }) => {
      const parsed = JSON.parse(init.body) as { requestId: string; operation: { type: string } }
      ops.push(parsed.operation)
      const isInitialList = ops.length === 1 && parsed.operation.type === "list"
      queueMicrotask(() => {
        handleMachineAccounts(
          {
            type: WS_EVENTS.MACHINE_ACCOUNTS,
            machineId: "m1",
            requestId: parsed.requestId,
            snapshot: MULTI_SNAPSHOT,
            ...(isInitialList ? { error: { code: "ACCOUNTS_CONFLICT", message: "conflict" } } : {}),
          },
          { queryClient: client } as PresenceMachineEventContext,
        )
      })
      return { dispatched: true, requestId: parsed.requestId }
    })

    const chip = view.getByTestId(tid.machineRuntimeChip("m1", "claude"))
    expect(chip.querySelector('[data-slot="runtime-account-count"]')).toHaveTextContent("6")
    expect(chip.querySelector('[data-slot="runtime-account-dot"]')).not.toBeNull()

    fireEvent.click(chip)
    const popover = await view.findByTestId(tid.machineRuntimePopover("m1", "claude"))
    await waitFor(() => expect(popover).toHaveTextContent("Accounts changed on this machine."))
    expect(popover.querySelector('[role="radiogroup"][data-slot="invite-link-well"]')).not.toBeNull()
    expect(popover.querySelector('[data-slot="runtime-auto-switch-card"]')).not.toBeNull()
    expect(popover).toHaveTextContent("#1")
    expect(popover).toHaveTextContent("Active")
    expect(popover).toHaveTextContent("3% left")
    expect(popover).toHaveTextContent("Switching soon")
    expect(popover).toHaveTextContent("Signed out")
    expect(popover).toHaveTextContent("Sign in again")
    expect(popover).toHaveTextContent("Signing in…")
    expect(popover).toHaveTextContent("Needs attention")
    expect(popover).toHaveTextContent("Quota unavailable")
    for (const pattern of BANNED_INTERNAL_WORDS) {
      expect(popover.textContent).not.toMatch(pattern)
    }

    // Transient error MUST NOT disable controls (P0-4 regression guard)!
    await waitFor(() => expect(ops).toHaveLength(1))
    const workRadio = view.getByTestId(tid.machineRuntimeAccountRow("m1", "claude", "work")).querySelector('button[role="radio"]')!
    expect(workRadio).not.toBeDisabled()
    fireEvent.click(workRadio)
    await waitFor(() => expect(ops.at(-1)).toEqual({ type: "switch", poolId: "claude", accountId: "work", expectedRevision: 4 }))

    // Clicking "Sign in again" forwards accountId for in-place re-auth (P0-7)!
    const personalRadio = view.getByTestId(tid.machineRuntimeAccountRow("m1", "claude", "personal")).querySelector('button[role="radio"]')!
    fireEvent.click(personalRadio)
    await waitFor(() => expect(ops.at(-1)).toEqual({ type: "login_start", poolId: "claude", accountId: "personal" }))

    // Default account menu omits Rename/Remove; supports Move down.
    fireEvent.click(view.getByTestId(tid.machineRuntimeAccountMenu("m1", "claude", "default")))
    await screen.findByRole("menuitem", { name: "Move down" })
    expect(screen.queryByRole("menuitem", { name: "Rename" })).toBeNull()
    expect(screen.queryByRole("menuitem", { name: "Remove" })).toBeNull()
    fireEvent.click(screen.getByRole("menuitem", { name: "Move down" }))
    await waitFor(() => expect(ops.at(-1)).toMatchObject({ type: "reorder", poolId: "claude" }))

    // Non-default account menu supports Move up, Rename (Escape & cancel button & submit save), and Remove.
    fireEvent.click(view.getByTestId(tid.machineRuntimeAccountMenu("m1", "claude", "work")))
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move up" }))
    await waitFor(() => expect(ops.at(-1)).toMatchObject({ type: "reorder", poolId: "claude" }))

    fireEvent.click(view.getByTestId(tid.machineRuntimeAccountMenu("m1", "claude", "work")))
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }))
    const renameInput = screen.getByLabelText("Account name")
    expect(renameInput).toHaveAttribute("maxlength", "64")
    fireEvent.keyDown(renameInput, { key: "Enter" })
    fireEvent.keyDown(renameInput, { key: "Escape" })
    await waitFor(() => expect(screen.queryByLabelText("Account name")).toBeNull())
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Rename" })).toBeNull())

    fireEvent.click(view.getByTestId(tid.machineRuntimeAccountMenu("m1", "claude", "work")))
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }))
    fireEvent.click(screen.getByRole("button", { name: "Cancel rename" }))
    await waitFor(() => expect(screen.queryByLabelText("Account name")).toBeNull())
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Rename" })).toBeNull())

    fireEvent.click(view.getByTestId(tid.machineRuntimeAccountMenu("m1", "claude", "work")))
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }))
    const renameInput2 = screen.getByLabelText("Account name")
    fireEvent.change(renameInput2, { target: { value: "Team Primary" } })
    fireEvent.submit(renameInput2.closest("form")!)
    await waitFor(() => expect(ops.at(-1)).toEqual({ type: "rename", poolId: "claude", accountId: "work", label: "Team Primary", expectedRevision: 4 }))

    await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Remove" })).toBeNull())
    fireEvent.click(view.getByTestId(tid.machineRuntimeAccountMenu("m1", "claude", "work")))
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }))
    const removeDialog = await screen.findByRole("alertdialog", { name: /^Remove .+\?$/ })
    expect(ops.at(-1)).toMatchObject({ type: "rename" })
    fireEvent.click(within(removeDialog).getByRole("button", { name: "Remove" }))
    await waitFor(() => expect(ops.at(-1)).toEqual({ type: "remove", poolId: "claude", accountId: "work", expectedRevision: 4 }))

    // Auto-switch toggle & real Select threshold control (combobox + options).
    const user = setupUser()
    fireEvent.click(view.getByTestId(tid.machineRuntimeAutoSwitch("m1", "claude")))
    await waitFor(() => expect(ops.at(-1)).toEqual({ type: "set_policy", poolId: "claude", autoSwitchEnabled: false, switchThresholdPercent: 5, expectedRevision: 4 }))

    const thresholdTrigger = screen.getByRole("combobox", { name: "Auto-switch threshold: Below 5%" })
    expect(thresholdTrigger).toHaveClass("alook-field-touch", "data-[size=sm]:h-8")
    await user.click(thresholdTrigger)
    await user.click(await screen.findByRole("option", { name: "Below 10%" }))
    await waitFor(() => expect(ops.at(-1)).toEqual({ type: "set_policy", poolId: "claude", autoSwitchEnabled: true, switchThresholdPercent: 10, expectedRevision: 4 }))
    // Selecting an option from the Select popup must keep the outer runtime Popover open.
    expect(view.getByTestId(tid.machineRuntimePopover("m1", "claude"))).toBeInTheDocument()
  })

  it("shows conditional paste-code input ONLY on awaiting_code, keeps Cancel enabled during busy, intercepts external links, and strips raw flow errors", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })

    const pendingPool: MachineAccountPoolState = {
      ...MULTI_SNAPSHOT.pools[0]!,
      loginFlow: {
        flowId: "flow-local",
        status: "pending",
        verificationUrl: "https://claude.ai/oauth/authorize",
        userCode: "K7M9-4X2P",
        error: "ENOENT /Users/private/secret/path",
      },
    }
    const localSnapshot: MachineAccountsSnapshot = { revision: 5, pools: [pendingPool] }
    const { client, ...view } = renderWithClient(BASE_MACHINE, {
      snapshot: localSnapshot,
      pendingRequestId: "req-busy",
      pendingOperation: "login_start",
    })
    const ops = wireAutoAck(client, localSnapshot)

    fireEvent.click(view.getByTestId(tid.machineRuntimeChip("m1", "claude")))
    const popover = await view.findByTestId(tid.machineRuntimePopover("m1", "claude"))
    expect(popover.querySelector('[data-slot="runtime-account-login-panel"]')).not.toBeNull()
    expect(popover.querySelector('[data-slot="runtime-account-login-panel"] [data-slot="invite-link-well"]')).not.toBeNull()
    expect(popover).toHaveTextContent("Waiting for sign-in…")
    expect(popover).toHaveTextContent("K7M9-4X2P")
    expect(popover).toHaveTextContent("Sign-in didn't finish. Try again.")
    expect(popover).not.toHaveTextContent("/Users/private")
    expect(screen.queryByLabelText("Paste verification code")).toBeNull()

    // External sign-in link uses native-safe handler; copy buttons work and handle clipboard failure.
    const signInAnchor = popover.querySelector<HTMLAnchorElement>('a[href="https://claude.ai/oauth/authorize"]')!
    expect(signInAnchor).not.toBeNull()
    fireEvent.click(signInAnchor)
    expect(mocks.handleExternalLink).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole("button", { name: "Copy sign-in code" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole("button", { name: "Copy sign-in link" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2))
    writeText.mockRejectedValueOnce(new Error("denied"))
    fireEvent.click(screen.getByRole("button", { name: "Copy sign-in code" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(3))

    // Cancel button MUST stay clickable even while busy (P1-11 / P1-9)!
    const cancelBtn = screen.getByRole("button", { name: "Cancel" })
    expect(cancelBtn).not.toBeDisabled()
    fireEvent.click(cancelBtn)
    await waitFor(() => expect(ops.at(-1)).toEqual({ type: "login_cancel", poolId: "claude", flowId: "flow-local" }))

    // Switching to awaiting_code renders paste-code form with maxLength=4096; on claude, submitting code
    // unlocks once the request settles so a wrong-code re-prompt never traps the user in Verifying…
    act(() => {
      client.setQueryData<MachineAccountsCacheEntry>(communityKeys.machineAccounts("m1"), {
        snapshot: {
          revision: 6,
          pools: [{
            ...MULTI_SNAPSHOT.pools[0]!,
            loginFlow: {
              flowId: "flow-remote",
              status: "awaiting_code",
              verificationUrl: "https://claude.ai/oauth/authorize?remote=1",
            },
          }],
        },
      })
    })
    const codeInput = await screen.findByLabelText("Paste verification code")
    expect(codeInput).toHaveAttribute("maxlength", "4096")
    fireEvent.change(codeInput, { target: { value: "  AUTH-9988  " } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await waitFor(() => expect(ops.at(-1)).toEqual({ type: "login_submit_code", poolId: "claude", flowId: "flow-remote", code: "AUTH-9988" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Submit" })).not.toBeDisabled())
    view.unmount()

    // On agy (single-shot stdin close), submitting code transitions to persistent Verifying… until flow changes,
    // and unlocks immediately if the submit request fails.
    const agyAwaitingSnapshot: MachineAccountsSnapshot = {
      revision: 7,
      pools: [
        ...MULTI_SNAPSHOT.pools,
        {
          poolId: "agy",
          activeAccountId: null,
          autoSwitchEnabled: false,
          switchThresholdPercent: 5,
          accounts: [{ id: "default", label: "Default", isDefault: true, order: 0, status: "ready", quota: quota(80) }],
          loginFlow: {
            flowId: "flow-agy",
            status: "awaiting_code",
            verificationUrl: "https://accounts.google.com/o/oauth2/auth",
          },
        },
      ],
    }
    const agyView = renderWithClient(BASE_MACHINE, { snapshot: agyAwaitingSnapshot })
    const agyOps = wireAutoAck(agyView.client, agyAwaitingSnapshot)
    fireEvent.click(agyView.getByTestId(tid.machineActions("m1")))
    fireEvent.click(await agyView.findByTestId(tid.machineManageAccounts("m1")))
    await agyView.findByTestId(tid.machineManageAccountsDialog("m1"))
    fireEvent.click(screen.getByRole("tab", { name: /Antigravity/ }))
    const agyInput = await screen.findByLabelText("Paste verification code")
    fireEvent.change(agyInput, { target: { value: "4/0AfrAgyCode" } })
    fireEvent.click(screen.getByRole("button", { name: "Submit" }))
    await waitFor(() => expect(agyOps.at(-1)).toEqual({ type: "login_submit_code", poolId: "agy", flowId: "flow-agy", code: "4/0AfrAgyCode" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Verifying…" })).toBeDisabled())
    expect(screen.getByText("Verifying sign-in…")).toBeInTheDocument()
    agyView.unmount()
  })

  it("opens MachineAccountsDialog bottom Sheet directly on mobile multi-account chip tap and disables controls when machine is offline", async () => {
    mocks.isMobile = true
    const { client, ...view } = renderWithClient(BASE_MACHINE, { snapshot: MULTI_SNAPSHOT })
    const ops = wireAutoAck(client, MULTI_SNAPSHOT)

    fireEvent.click(view.getByTestId(tid.machineRuntimeChip("m1", "claude")))
    const sheet = await view.findByTestId(tid.machineManageAccountsDialog("m1"))
    expect(sheet).toHaveTextContent("Manage accounts")
    await waitFor(() => expect(ops).toEqual([{ type: "list", refreshQuota: false }]))

    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    await waitFor(() => expect(view.queryByTestId(tid.machineManageAccountsDialog("m1"))).toBeNull())
    view.unmount()

    // Offline machine shows plain-language notice and disables all controls.
    mocks.isMobile = false
    const offlineView = renderWithClient({ ...BASE_MACHINE, status: "offline" })
    fireEvent.click(offlineView.getByTestId(tid.machineActions("m1")))
    fireEvent.click(await offlineView.findByTestId(tid.machineManageAccounts("m1")))
    const dialog = await offlineView.findByTestId(tid.machineManageAccountsDialog("m1"))
    expect(dialog).toHaveTextContent("This machine is offline. Reconnect it to manage accounts.")
    expect(offlineView.getByTestId(tid.machineRuntimeAddAccount("m1", "claude"))).toBeDisabled()
    offlineView.unmount()

    // Failed loginFlow surfaces safe mapped error (e.g. LOGIN_TIMEOUT) while keeping + Add account retryable,
    // and DAEMON_UPDATE_REQUIRED disables Refresh quotas even while online.
    const failedView = renderWithClient(BASE_MACHINE, {
      snapshot: {
        revision: 7,
        pools: [{
          ...MULTI_SNAPSHOT.pools[0]!,
          loginFlow: { flowId: "flow-timeout", status: "failed", error: "LOGIN_TIMEOUT" },
        }],
      },
      error: "Update Alook on this machine to manage accounts.",
      errorCode: "DAEMON_UPDATE_REQUIRED",
    })
    fireEvent.click(failedView.getByTestId(tid.machineActions("m1")))
    fireEvent.click(await failedView.findByTestId(tid.machineManageAccounts("m1")))
    const failedDialog = await failedView.findByTestId(tid.machineManageAccountsDialog("m1"))
    expect(failedDialog).toHaveTextContent("Sign-in timed out. Try again.")
    expect(screen.getByRole("button", { name: "Refresh quotas" })).toBeDisabled()
    act(() => {
      failedView.client.setQueryData<MachineAccountsCacheEntry>(communityKeys.machineAccounts("m1"), {
        snapshot: {
          revision: 8,
          pools: [{
            ...MULTI_SNAPSHOT.pools[0]!,
            loginFlow: { flowId: "flow-net", status: "failed", error: "LOGIN_NETWORK_ERROR" },
          }],
        },
      })
    })
    await waitFor(() => expect(failedDialog).toHaveTextContent("Check your network or proxy settings"))
    act(() => {
      failedView.client.setQueryData<MachineAccountsCacheEntry>(communityKeys.machineAccounts("m1"), {
        snapshot: {
          revision: 9,
          pools: [{
            ...MULTI_SNAPSHOT.pools[0]!,
            loginFlow: { flowId: "flow-nocreds", status: "failed", error: "LOGIN_NO_CREDENTIALS" },
          }],
        },
      })
    })
    await waitFor(() => expect(failedDialog).toHaveTextContent("Sign-in finished, but your account couldn't be saved. Try again."))
    expect(failedDialog.textContent).not.toMatch(/isolated/i)
    failedView.unmount()

    // All 5 pools (Claude, Codex, Antigravity, Devin, OpenCode) render single-row scrollable TabsList without wrapping,
    // reactive pools show "Ready" / "Rate limited", OpenCode awaiting_code prompts for API key,
    // and legacy accounts-v1-only daemon shows DAEMON_UPDATE_REQUIRED on reactive tabs without wedging.
    const allFiveMachine: MachineWithOptionalCapabilities = {
      ...BASE_MACHINE,
      availableRuntimes: [
        ...BASE_MACHINE.availableRuntimes!,
        { id: "devin", version: "0.16.0", status: "healthy", installMethod: "native", updateCapability: "manual" },
        { id: "opencode", version: "2.0.28", status: "healthy", installMethod: "native", updateCapability: "manual" },
      ],
    }
    const allFiveSnapshot: MachineAccountsSnapshot = {
      revision: 8,
      pools: [
        ...MULTI_SNAPSHOT.pools,
        { poolId: "codex", activeAccountId: null, autoSwitchEnabled: false, switchThresholdPercent: 5, accounts: [{ id: "default", label: "Default", isDefault: true, order: 0, status: "ready", quota: quota(80) }] },
        { poolId: "agy", activeAccountId: null, autoSwitchEnabled: false, switchThresholdPercent: 5, accounts: [{ id: "default", label: "Default", isDefault: true, order: 0, status: "ready", quota: quota(85) }] },
        {
          poolId: "devin",
          activeAccountId: "devin-work",
          autoSwitchEnabled: true,
          switchThresholdPercent: 5,
          accounts: [
            { id: "default", label: "Default", isDefault: true, order: 0, status: "ready", cooldownUntil: new Date(Date.now() + 900_000).toISOString() },
            { id: "devin-work", label: "Work", isDefault: false, order: 1, status: "ready" },
          ],
          loginFlow: { flowId: "flow-devin", status: "awaiting_code", verificationUrl: "https://app.devin.ai/cli-login" },
        },
        {
          poolId: "opencode",
          activeAccountId: null,
          autoSwitchEnabled: false,
          switchThresholdPercent: 5,
          accounts: [{ id: "default", label: "Default", isDefault: true, order: 0, status: "ready" }],
          loginFlow: { flowId: "flow-oc", status: "awaiting_code", verificationUrl: "https://opencode.ai/auth" },
        },
      ],
    }
    const reactiveView = renderWithClient(allFiveMachine, { snapshot: allFiveSnapshot })
    fireEvent.click(reactiveView.getByTestId(tid.machineActions("m1")))
    fireEvent.click(await reactiveView.findByTestId(tid.machineManageAccounts("m1")))
    const reactiveDialog = await reactiveView.findByTestId(tid.machineManageAccountsDialog("m1"))
    const tabList = screen.getByRole("tablist")
    const scroller = tabList.parentElement
    expect(tabList.className).not.toContain("flex-wrap")
    expect(tabList.className).toContain("flex-nowrap")
    expect(tabList.className).toContain("overflow-visible")
    expect(tabList.className).toContain("group-data-horizontal/tabs:h-8")
    expect(scroller?.className).toContain("overflow-x-auto")
    expect(scroller?.className).toContain("scroll-fade-x")
    expect(scroller?.className).toContain("py-2")
    expect(scroller?.className).toContain("-my-2")
    expect(screen.getAllByRole("tab")).toHaveLength(5)
    // TabsCount renders for multi-account pools (Claude=6, Devin=2) and omits single-account pools (Codex/Antigravity/OpenCode).
    const tabCounts = Array.from(tabList.querySelectorAll('[data-slot="tabs-count"]')).map((el) => el.textContent)
    expect(tabCounts).toEqual(["6", "2"])

    fireEvent.click(screen.getByRole("tab", { name: /Devin/ }))
    expect(reactiveDialog).toHaveTextContent("Limit reached")
    expect(reactiveDialog).toHaveTextContent("Ready")
    expect(reactiveDialog).not.toHaveTextContent("Quota unavailable")
    expect(reactiveDialog).toHaveTextContent("Auto-switch at limit")
    expect(reactiveDialog).not.toHaveTextContent("Below 5%")
    expect(screen.queryByRole("button", { name: "Refresh quotas" })).toBeNull()
    expect(screen.getByLabelText("Paste sign-in code")).toBeInTheDocument()
    for (const banned of BANNED_INTERNAL_WORDS) {
      expect(reactiveDialog.textContent ?? "").not.toMatch(banned)
    }

    fireEvent.click(screen.getByRole("tab", { name: /OpenCode/ }))
    expect(reactiveDialog).toHaveTextContent("Ready")
    expect(reactiveDialog).toHaveTextContent("Auto-switch at limit")
    expect(screen.getByLabelText("Paste your OpenCode API key")).toBeInTheDocument()
    expect(reactiveDialog).toHaveTextContent("opencode.ai/auth")
    reactiveView.unmount()

    // Old accounts-v1-only daemon disables reactive-only Devin/OpenCode tabs with DAEMON_UPDATE_REQUIRED notice
    const legacyReactiveView = renderWithClient(
      { ...allFiveMachine, capabilities: [MACHINE_ACCOUNTS_CAPABILITY] },
      { snapshot: SINGLE_SNAPSHOT },
    )
    fireEvent.click(legacyReactiveView.getByTestId(tid.machineActions("m1")))
    fireEvent.click(await legacyReactiveView.findByTestId(tid.machineManageAccounts("m1")))
    const legacyDialog = await legacyReactiveView.findByTestId(tid.machineManageAccountsDialog("m1"))
    fireEvent.click(screen.getByRole("tab", { name: /Devin/ }))
    expect(legacyDialog).toHaveTextContent("Update Alook on this machine to manage accounts.")
    expect(legacyReactiveView.getByTestId(tid.machineRuntimeAddAccount("m1", "devin"))).toBeDisabled()
    legacyReactiveView.unmount()

    // Opening mobile Manage accounts directly on an off-screen 5th provider (OpenCode) attaches
    // useHorizontalOverflowRail inside the Portal, reveals the active tab, and translates vertical wheel scroll.
    mocks.isMobile = true
    const originalGetRect = HTMLElement.prototype.getBoundingClientRect
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.className.includes("scroll-fade-x")) return DOMRect.fromRect({ x: 16, y: 80, width: 358, height: 48 })
      if (this.getAttribute("role") === "tab" && this.textContent?.includes("OpenCode")) {
        return DOMRect.fromRect({ x: 460, y: 83, width: 112, height: 44 })
      }
      return originalGetRect.call(this)
    })
    try {
      const mobilePortalSnapshot: MachineAccountsSnapshot = {
        revision: 9,
        pools: [
          ...allFiveSnapshot.pools.filter((p) => p.poolId !== "opencode"),
          {
            poolId: "opencode",
            activeAccountId: null,
            autoSwitchEnabled: false,
            switchThresholdPercent: 5,
            accounts: [
              { id: "default", label: "Default", isDefault: true, order: 0, status: "ready" },
              { id: "oc-work", label: "Work", isDefault: false, order: 1, status: "ready" },
            ],
          },
        ],
      }
      const portalView = renderWithClient(allFiveMachine, { snapshot: mobilePortalSnapshot })
      wireAutoAck(portalView.client, mobilePortalSnapshot)
      fireEvent.click(portalView.getByTestId(tid.machineRuntimeChip("m1", "opencode")))
      await portalView.findByTestId(tid.machineManageAccountsDialog("m1"))
      const portalScroller = screen.getByRole("tablist").parentElement!
      Object.defineProperty(portalScroller, "scrollWidth", { value: 580, configurable: true })
      Object.defineProperty(portalScroller, "clientWidth", { value: 358, configurable: true })
      expect(portalScroller.scrollLeft).toBeGreaterThan(0)
      const beforeWheel = portalScroller.scrollLeft
      portalScroller.dispatchEvent(new WheelEvent("wheel", { deltaY: 20, cancelable: true }))
      expect(portalScroller.scrollLeft).toBe(beforeWheel + 20)
      portalView.unmount()
    } finally {
      rectSpy.mockRestore()
    }
  })

  it("renders distinct truncated emails, inline planName, deduplicates label, and omits reactive email", async () => {
    const longEmail = "very.long.account.identifier.for.truncation@enterprise-workspace.example.com"
    const richMachine: MachineWithOptionalCapabilities = {
      ...BASE_MACHINE,
      availableRuntimes: [
        ...BASE_MACHINE.availableRuntimes!,
        { id: "devin", version: "0.16.0", status: "healthy", installMethod: "native", updateCapability: "manual" },
        { id: "opencode", version: "2.0.28", status: "healthy", installMethod: "native", updateCapability: "manual" },
      ],
    }
    const richSnapshot: MachineAccountsSnapshot = {
      revision: 10,
      pools: [
        {
          poolId: "claude",
          activeAccountId: null,
          autoSwitchEnabled: true,
          switchThresholdPercent: 5,
          accounts: [
            {
              id: "default",
              label: "Default",
              email: "owner@example.com",
              isDefault: true,
              order: 0,
              status: "ready",
              quota: quota(82, 121, "Pro"),
            },
            {
              id: "same",
              label: "same@example.com",
              email: "  SAME@EXAMPLE.COM  ",
              isDefault: false,
              order: 1,
              status: "ready",
              quota: quota(64, 181, "Max"),
            },
            {
              id: "renamed",
              label: "Work",
              email: longEmail,
              isDefault: false,
              order: 2,
              status: "ready",
              quota: {
                status: "available",
                sourceEpoch: "P".repeat(22),
                planName: "Team",
                freshForSeconds: 300,
                limits: [],
              },
            },
          ],
        },
        {
          poolId: "devin",
          activeAccountId: null,
          autoSwitchEnabled: false,
          switchThresholdPercent: 5,
          accounts: [{ id: "default", label: "Default", isDefault: true, order: 0, status: "ready" }],
        },
        {
          poolId: "opencode",
          activeAccountId: null,
          autoSwitchEnabled: false,
          switchThresholdPercent: 5,
          accounts: [{ id: "default", label: "Default", isDefault: true, order: 0, status: "ready" }],
        },
      ],
    }

    const view = renderWithClient(richMachine, { snapshot: richSnapshot })
    wireAutoAck(view.client, richSnapshot)
    fireEvent.click(view.getByTestId(tid.machineActions("m1")))
    fireEvent.click(await view.findByTestId(tid.machineManageAccounts("m1")))
    await view.findByTestId(tid.machineManageAccountsDialog("m1"))

    // Default row shows muted email + inline planName with remaining quota
    const defaultRow = view.getByTestId(tid.machineRuntimeAccountRow("m1", "claude", "default"))
    const defaultEmail = defaultRow.querySelector('[data-slot="runtime-account-email"]')
    expect(defaultEmail).toHaveTextContent("owner@example.com")
    expect(defaultEmail).toHaveClass("min-w-0", "truncate")
    expect(defaultRow.querySelector('[data-slot="runtime-account-plan"]')).toHaveTextContent("Pro")
    expect(defaultRow).toHaveTextContent("82% left")

    // Managed row where email === label (case-insensitive trimmed) does not duplicate email
    const sameRow = view.getByTestId(tid.machineRuntimeAccountRow("m1", "claude", "same"))
    expect(sameRow.querySelector('[data-slot="runtime-account-email"]')).toBeNull()
    expect(sameRow).toHaveTextContent("same@example.com")
    expect(sameRow.querySelector('[data-slot="runtime-account-plan"]')).toHaveTextContent("Max")

    // Renamed managed row shows both label + truncated long email and planName + Quota unavailable when limits empty
    const renamedRow = view.getByTestId(tid.machineRuntimeAccountRow("m1", "claude", "renamed"))
    const renamedEmail = renamedRow.querySelector('[data-slot="runtime-account-email"]')
    expect(renamedRow).toHaveTextContent("Work")
    expect(renamedEmail).toHaveTextContent(longEmail)
    expect(renamedEmail).toHaveClass("min-w-0", "truncate")
    expect(renamedRow.querySelector('[data-slot="runtime-account-plan"]')).toHaveTextContent("Team")
    expect(renamedRow).toHaveTextContent("Quota unavailable")

    // Devin & OpenCode omit email cleanly
    fireEvent.click(screen.getByRole("tab", { name: /Devin/ }))
    const devinRow = view.getByTestId(tid.machineRuntimeAccountRow("m1", "devin", "default"))
    expect(devinRow.querySelector('[data-slot="runtime-account-email"]')).toBeNull()
    expect(devinRow).toHaveTextContent("Ready")

    fireEvent.click(screen.getByRole("tab", { name: /OpenCode/ }))
    const opencodeRow = view.getByTestId(tid.machineRuntimeAccountRow("m1", "opencode", "default"))
    expect(opencodeRow.querySelector('[data-slot="runtime-account-email"]')).toBeNull()
    expect(opencodeRow).toHaveTextContent("Ready")
  })
})
