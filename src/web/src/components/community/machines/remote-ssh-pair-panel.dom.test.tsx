import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, setupUser, waitFor, within } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({
  tauriInvoke: vi.fn(), copyTextToClipboard: vi.fn(),
  toastSuccess: vi.fn(), toastError: vi.fn(), trackAnalyticsEvent: vi.fn(),
}))
vi.mock("@alook/shared", async (importOriginal) => ({
  ...await importOriginal<typeof import("@alook/shared")>(),
  isTauri: () => true, isDesktop: () => true, tauriInvoke: mocks.tauriInvoke,
}))
vi.mock("@/lib/clipboard", () => ({ copyTextToClipboard: mocks.copyTextToClipboard }))
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }))
vi.mock("@/lib/analytics-foundation", () => ({
  analyticsNowMs: () => 1000, trackAnalyticsEvent: mocks.trackAnalyticsEvent,
}))

import { RemoteSshPairPanel } from "./remote-ssh-pair-panel"
import {
  resetDesktopSshSupportForTest,
  type DiscoveredSshHost, type ExistingSshMachineRef, type SshPairProgressEvent,
} from "@/lib/community/desktop-ssh-remote"

class FakeChannel<T> {
  onmessage: (payload: T) => void = () => {}
}
const host = (
  alias: string, hostname: string, user: string, extra?: Partial<DiscoveredSshHost>,
): DiscoveredSshHost => ({
  id: `${extra?.source ?? "ssh_config"}:${alias}`,
  alias, hostname, user, port: 22, source: "ssh_config", hasProxy: false, ...extra,
})
const SAMPLE_HOSTS: readonly DiscoveredSshHost[] = [
  host("prod-gpu-01", "10.0.1.42", "ubuntu"),
  host("staging-bastion", "172.16.4.18", "deploy", { port: 2222, hasProxy: true }),
  host("web-10", "192.168.12.10", "ci", { source: "known_hosts" }),
]
function renderPanel(overrides: Partial<React.ComponentProps<typeof RemoteSshPairPanel>> = {}) {
  const onEnsureToken = overrides.onEnsureToken ?? vi.fn(async () => "cmt_0123456789abcdef0123456789abcdef")
  const onSwitchToManual = overrides.onSwitchToManual ?? vi.fn()
  const onResetPairing = overrides.onResetPairing ?? vi.fn()
  const props: React.ComponentProps<typeof RemoteSshPairPanel> = {
    hosts: SAMPLE_HOSTS, connectedHostname: null, onEnsureToken, onResetPairing, onSwitchToManual, ...overrides,
  }
  return { ...render(<RemoteSshPairPanel {...props} />), props, onEnsureToken, onResetPairing, onSwitchToManual }
}
const rowOf = (c: HTMLElement, alias: string) => within(c.querySelector(`[data-ssh-host="${alias}"]`) as HTMLElement)
const hasView = (c: HTMLElement, name: string) => c.querySelector(`[data-ssh-view="${name}"]`) !== null

describe("RemoteSshPairPanel", () => {
  let prevTauri: PropertyDescriptor | undefined
  beforeEach(() => {
    vi.clearAllMocks()
    resetDesktopSshSupportForTest()
    mocks.copyTextToClipboard.mockResolvedValue(undefined)
    prevTauri = Object.getOwnPropertyDescriptor(window, "__TAURI__")
    Object.defineProperty(window, "__TAURI__", {
      configurable: true, writable: true, value: { core: { Channel: FakeChannel } },
    })
  })
  afterEach(() => {
    if (prevTauri) Object.defineProperty(window, "__TAURI__", prevTauri)
    else Reflect.deleteProperty(window, "__TAURI__")
    resetDesktopSshSupportForTest()
  })

  it("renders discovered hosts, filters via search, and supports empty & loading states", async () => {
    const user = setupUser()
    const view = renderPanel()
    for (const txt of ["prod-gpu-01", "ubuntu@10.0.1.42", "ProxyJump", "Recent"]) {
      expect(view.getByText(txt)).toBeInTheDocument()
    }
    const search = view.getByRole("searchbox", { name: "Search saved SSH hosts" })
    await user.type(search, "staging")
    expect(view.getByText("staging-bastion")).toBeInTheDocument()
    expect(view.queryByText("prod-gpu-01")).toBeNull()
    await user.clear(search)
    await user.type(search, "does-not-exist")
    expect(view.getByText('No saved hosts match "does-not-exist".')).toBeInTheDocument()
    view.rerender(<RemoteSshPairPanel {...view.props} hosts={[]} />)
    expect(view.getByText(/No saved SSH hosts found/)).toBeInTheDocument()
    expect(view.getByRole("textbox", { name: "SSH address" })).toBeInTheDocument()
    view.rerender(<RemoteSshPairPanel {...view.props} hosts={[]} loadingHosts />)
    expect(view.getByRole("status", { name: "Looking for saved SSH hosts…" })).toBeInTheDocument()
  })

  it("prevents online duplicates without prefix false positives and reconnects offline machines", async () => {
    const user = setupUser()
    const existingMachines: readonly ExistingSshMachineRef[] = [
      { id: "cm_web1", hostname: "web-1", displayName: "Web 1", status: "online" },
      { id: "cm_gpu_online", hostname: "prod-gpu-01", displayName: "Prod GPU", status: "online" },
      { id: "cm_staging_off", hostname: "staging-bastion", displayName: "Staging", status: "offline" },
    ]
    const onEnsureToken = vi.fn(async () => "cmt_reconnect_token_0123456789abcdef")
    mocks.tauriInvoke.mockImplementation(async (_c: string, a?: { runId?: unknown }) => ({ ok: true, runId: a?.runId }))
    const view = renderPanel({ existingMachines, onEnsureToken })
    expect(rowOf(view.container, "prod-gpu-01").getByText("Connected")).toBeInTheDocument()
    expect(rowOf(view.container, "prod-gpu-01").queryByRole("button", { name: "Connect" })).toBeNull()
    expect(rowOf(view.container, "web-10").getByRole("button", { name: "Connect" })).toBeInTheDocument()
    expect(rowOf(view.container, "web-10").queryByText("Connected")).toBeNull()
    await user.click(view.getByRole("button", { name: "Connect by address" }))
    const input = view.getByRole("textbox", { name: "SSH address" })
    await user.type(input, "ubuntu@prod-gpu-01")
    expect(view.getByRole("status")).toHaveTextContent("Prod GPU is already connected.")
    expect(within(input.closest("form")!).getByRole("button", { name: "Connect" })).not.toBeDisabled()
    const staging = rowOf(view.container, "staging-bastion")
    expect(staging.getByText("Offline")).toBeInTheDocument()
    await user.click(staging.getByRole("button", { name: "Reconnect" }))
    await waitFor(() => expect(mocks.tauriInvoke).toHaveBeenCalledWith(
      "ssh_remote_pair_activate",
      expect.objectContaining({ machineKey: "cmt_reconnect_token_0123456789abcdef", machineId: "cm_staging_off" }),
    ))
    expect(mocks.tauriInvoke).toHaveBeenCalledWith(
      "ssh_remote_pair_prepare",
      expect.objectContaining({ target: "staging-bastion", port: 2222, machineId: "cm_staging_off" }),
    )
    expect(onEnsureToken).toHaveBeenCalledWith("cm_staging_off")
  })

  it("streams 4-step Tauri Channel progress to Computer online and emits strictly 0-PII telemetry", async () => {
    const user = setupUser()
    let channel: FakeChannel<SshPairProgressEvent> | null = null
    let resolvePrepare!: (val: unknown) => void
    let runId = ""
    const emit = (stage: SshPairProgressEvent["stage"], status: SshPairProgressEvent["status"]) =>
      channel?.onmessage({ runId, stage, status })
    mocks.tauriInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      channel = args?.onProgress as FakeChannel<SshPairProgressEvent>
      if (cmd === "ssh_remote_pair_prepare") {
        runId = String(args?.runId)
        return new Promise((resolve) => { resolvePrepare = resolve })
      }
      emit("activate", "running")
      emit("activate", "ok")
      emit("done", "ok")
      return { ok: true, runId }
    })
    const view = renderPanel()
    await user.click(rowOf(view.container, "prod-gpu-01").getByRole("button", { name: "Connect" }))
    expect(view.onEnsureToken).not.toHaveBeenCalled()
    expect(view.getByText("Checking your remote computer…")).toBeInTheDocument()
    act(() => {
      emit("confirm", "running")
      emit("connect", "ok")
      emit("install", "running")
    })
    expect(view.getByText("Installing and verifying Alook on this remote computer…")).toBeInTheDocument()
    act(() => { emit("install", "ok") })
    await act(async () => { resolvePrepare({ ok: true, runId }) })
    await waitFor(() => expect(view.onEnsureToken).toHaveBeenCalledTimes(1))
    view.rerender(<RemoteSshPairPanel {...view.props} connectedHostname="prod-gpu-01" />)
    await waitFor(() => {
      expect(view.getByText("Ready for your bots. You can close this window.")).toBeInTheDocument()
      expect(view.getByText("Online")).toBeInTheDocument()
    })
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "operation", name: "machine.ssh_enroll", surface: "pair_sheet",
      target: "ssh_config", outcome: "ok", durationMs: 0,
    })
    const serialized = JSON.stringify(mocks.trackAnalyticsEvent.mock.calls)
    for (const pii of ["prod-gpu-01", "10.0.1.42", "ubuntu"]) expect(serialized).not.toContain(pii)
    await user.click(view.getByRole("button", { name: "Connect another computer" }))
    expect(view.onResetPairing).toHaveBeenCalledTimes(1)
    expect(hasView(view.container, "hosts")).toBe(true)
  })

  it.each([
    ["unknown_host_key", "Verify this computer's fingerprint first", "ssh -- prod-gpu-01"],
    ["host_key_changed", "Host fingerprint changed", "ssh-keygen -R 10.0.1.42"],
    ["auth_required", "This server needs a password or sign-in prompt", undefined],
    ["busy", "Another remote connection is in progress", undefined],
    ["connection_failed", "Couldn't reach this remote server", undefined],
    ["unsupported_platform", "Automatic setup isn't supported here", undefined],
  ] as const)("renders error guidance for %s", async (errorCode, expectedTitle, recoveryCommand) => {
    const user = setupUser()
    mocks.tauriInvoke.mockResolvedValueOnce({ ok: false, runId: "r_err", errorCode, recoveryCommand })
    const view = renderPanel()
    const click = (name: string) => user.click(view.getByRole("button", { name }))
    await user.click(rowOf(view.container, "prod-gpu-01").getByRole("button", { name: "Connect" }))
    await waitFor(() => expect(view.getByText(expectedTitle)).toBeInTheDocument())
    expect(view.container.textContent).not.toContain("StrictHostKeyChecking=no")
    if (recoveryCommand) {
      expect(view.getByText(recoveryCommand)).toBeInTheDocument()
      await click("Copy command")
      expect(mocks.copyTextToClipboard).toHaveBeenCalledWith(recoveryCommand)
      expect(mocks.toastSuccess).toHaveBeenCalledWith("Command copied")
      mocks.copyTextToClipboard.mockRejectedValueOnce(new Error("denied"))
      await click("Copy command")
      expect(mocks.toastError).toHaveBeenCalledWith("Copy failed")
    }
    if (errorCode === "auth_required") {
      await click("Use Manual setup")
      expect(view.onSwitchToManual).toHaveBeenCalledTimes(1)
    }
    await click("Back to hosts")
    expect(hasView(view.container, "hosts")).toBe(true)
  })

  it("handles OS cancel, mid-flight Cancel race, token_failed, activation_failed, and rejected IPC", async () => {
    const user = setupUser()
    let resolvePrepare!: (val: unknown) => void
    let channel: FakeChannel<SshPairProgressEvent> | null = null
    mocks.tauriInvoke.mockImplementationOnce(async (_cmd: string, args?: Record<string, unknown>) => {
      channel = args?.onProgress as FakeChannel<SshPairProgressEvent>
      return new Promise((resolve) => { resolvePrepare = resolve })
    })
    const onEnsureToken = vi.fn(async (): Promise<string | null> => null)
    const view = renderPanel({ hosts: [], onEnsureToken })
    const click = (name: string) => user.click(view.getByRole("button", { name }))
    const submitManual = () => fireEvent.submit(view.getByRole("textbox", { name: "SSH address" }).closest("form")!)
    await user.type(view.getByRole("textbox", { name: "SSH address" }), "ubuntu@10.0.1.99:2222")
    submitManual()
    expect(hasView(view.container, "progress")).toBe(true)
    await click("Cancel")
    await act(async () => {
      channel?.onmessage({ runId: "late", stage: "install", status: "running" })
      resolvePrepare({ ok: true, runId: "late" })
    })
    expect(hasView(view.container, "hosts")).toBe(true)
    expect(onEnsureToken).not.toHaveBeenCalled()

    mocks.tauriInvoke.mockResolvedValueOnce({ ok: true, runId: "r_tok" })
    submitManual()
    await waitFor(() => expect(view.getByText("Couldn't connect over SSH")).toBeInTheDocument())
    onEnsureToken.mockResolvedValueOnce("cmt_0123456789abcdef0123456789abcdef")
    mocks.tauriInvoke
      .mockResolvedValueOnce({ ok: true, runId: "r_act" })
      .mockResolvedValueOnce({ ok: false, runId: "r_act" })
    await click("Try again")
    await waitFor(() => expect(view.container.querySelector('[data-ssh-error="activation_failed"]')).not.toBeNull())
    mocks.tauriInvoke.mockResolvedValueOnce({ ok: false, runId: "r_cancel", errorCode: "cancelled" })
    await click("Try again")
    await waitFor(() => expect(hasView(view.container, "hosts")).toBe(true))
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(expect.objectContaining({
      name: "machine.ssh_enroll", outcome: "cancelled", errorCode: "cancelled",
    }))
    mocks.tauriInvoke.mockRejectedValueOnce(new Error("ipc crash"))
    submitManual()
    await waitFor(() => expect(view.getByText("Couldn't connect over SSH")).toBeInTheDocument())
  })
})
