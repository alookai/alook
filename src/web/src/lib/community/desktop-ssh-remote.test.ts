import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => true), isDesktop: vi.fn(() => true), tauriInvoke: vi.fn(),
  isLocalServiceEnvironment: vi.fn(() => false), trackAnalyticsEvent: vi.fn(),
}))
vi.mock("@alook/shared", async (importOriginal) => ({
  ...await importOriginal<typeof import("@alook/shared")>(),
  isTauri: mocks.isTauri, isDesktop: mocks.isDesktop, tauriInvoke: mocks.tauriInvoke,
}))
vi.mock("@/lib/utils", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/utils")>(),
  isLocalServiceEnvironment: mocks.isLocalServiceEnvironment,
}))
vi.mock("@/lib/analytics-foundation", () => ({ trackAnalyticsEvent: mocks.trackAnalyticsEvent }))

import {
  activateSshRemotePair, discoverSshHosts, formatSshAddress, matchExistingMachineForSshHost,
  parseManualSshInput, prepareSshRemotePair, resetDesktopSshSupportForTest, trackSshEnrollEvent,
  type SshPairProgressEvent,
} from "./desktop-ssh-remote"

class FakeChannel<T> {
  onmessage: (payload: T) => void = () => {}
}
const TOKEN = "cmt_0123456789abcdef0123456789abcdef"

describe("desktop-ssh-remote", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetDesktopSshSupportForTest()
    mocks.isTauri.mockReturnValue(true)
    mocks.isDesktop.mockReturnValue(true)
    mocks.isLocalServiceEnvironment.mockReturnValue(false)
    vi.stubGlobal("window", { __TAURI__: { core: { Channel: FakeChannel } } })
    vi.stubGlobal("location", { origin: "https://alook.ai" })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    resetDesktopSshSupportForTest()
  })

  it("formats addresses, parses manual targets, and matches existing machines safely", () => {
    expect(formatSshAddress({ hostname: "10.0.1.42", user: "ubuntu", port: 22 })).toBe("ubuntu@10.0.1.42")
    expect(formatSshAddress({ hostname: "172.16.4.18", user: "deploy", port: 2222 })).toBe("deploy@172.16.4.18:2222")
    expect(formatSshAddress({ hostname: "prod-gpu-01", user: null, port: null })).toBe("prod-gpu-01")
    const valid: ReadonlyArray<[string, { target: string; user?: string; port?: number }]> = [
      ["ubuntu@10.0.1.42", { target: "10.0.1.42", user: "ubuntu" }],
      ["deploy@bastion.internal:2222", { target: "bastion.internal", user: "deploy", port: 2222 }],
      ["prod-gpu-01", { target: "prod-gpu-01" }],
      ["admin@[2001:db8::1]:2200", { target: "2001:db8::1", user: "admin", port: 2200 }],
      ["2001:db8::1", { target: "2001:db8::1" }],
    ]
    for (const [raw, expected] of valid) expect(parseManualSshInput(raw)).toEqual(expected)
    const invalid = [
      "", "   ", "-oProxyCommand=id", "ssh://ubuntu@10.0.1.42", "ubuntu@10.0.1.42;id",
      "ubuntu@10.0.1.42:0", "ubuntu@10.0.1.42:70000", "ubuntu@10.0.1.42:abc", "@10.0.1.42",
      "-bad@10.0.1.42", "a@b@10.0.1.42", "ubuntu@-host", "ubuntu@[2001:db8::1]:0", "..", ".", "host with spaces",
    ]
    for (const raw of invalid) expect(parseManualSshInput(raw), raw).toBeNull()

    const machines = [
      { id: "m_web1", hostname: "web-1.local", displayName: "Web 1", status: "online" },
      { id: "m_web10", hostname: "web-10", displayName: "Web 10", status: "online" },
      { id: "m_gpu_off", hostname: "prod-gpu-01.internal.acme.com", displayName: "GPU Box", status: "offline" },
      { id: "m_ip", hostname: "10.0.1.42", displayName: null, status: "online" },
    ]
    const cases: ReadonlyArray<[string, string, string | null]> = [
      ["web-1", "10.0.0.1", "m_web1"], ["web-10", "10.0.0.10", "m_web10"], ["web-100", "10.0.0.100", null],
      ["prod-gpu-01", "10.0.2.99", "m_gpu_off"], ["other", "10.0.1.42", "m_ip"], ["other", "10.0.1.43", null],
    ]
    for (const [alias, hostname, id] of cases) {
      expect(matchExistingMachineForSshHost({ alias, hostname }, machines)?.id ?? null).toBe(id)
    }
    expect(matchExistingMachineForSshHost({ alias: "web-1", hostname: "10.0.0.1" }, [])).toBeNull()
    expect(matchExistingMachineForSshHost({ alias: "", hostname: "" }, machines)).toBeNull()
    const dupes = [
      { id: "m_off", hostname: "gpu-box", status: "offline" },
      { id: "m_on", hostname: "gpu-box", status: "online" },
    ]
    expect(matchExistingMachineForSshHost({ alias: "gpu-box", hostname: "10.0.1.1" }, dupes)?.id).toBe("m_on")
    expect(matchExistingMachineForSshHost({ alias: "gpu-box", hostname: "10.0.1.1" }, dupes, "m_off")?.id).toBe("m_off")
  })

  it("handles discoverSshHosts across non-desktop, valid payloads, N-1/ACL rejections, and errors", async () => {
    const expectDiscover = async (expected: unknown) => expect(await discoverSshHosts()).toEqual(expected)
    mocks.isDesktop.mockReturnValue(false)
    await expectDiscover({ sshAvailable: false, hosts: [], unsupported: false })
    expect(mocks.tauriInvoke).not.toHaveBeenCalled()

    mocks.isDesktop.mockReturnValue(true)
    const row = (alias: string, hostname: string, extra = {}) => ({ alias, hostname, ...extra })
    mocks.tauriInvoke.mockResolvedValueOnce({
      sshAvailable: true,
      hosts: [
        row("prod-gpu-01", "10.0.1.42", { user: "ubuntu", port: 22, source: "ssh_config", hasProxy: false }),
        row("build-04", "192.168.1.4", { user: "", port: 99999, source: "known_hosts", hasProxy: true }),
        row("", ""), null,
      ],
    })
    const res = await discoverSshHosts()
    expect(res.sshAvailable).toBe(true)
    expect(res.hosts).toEqual([
      expect.objectContaining({ id: "ssh_config:prod-gpu-01:22:0", alias: "prod-gpu-01", user: "ubuntu", port: 22 }),
      expect.objectContaining({ id: "known_hosts:build-04:22:1", alias: "build-04", user: null, hasProxy: true }),
    ])
    for (const msg of [
      "Command ssh_discover_hosts not found",
      "ssh_discover_hosts not allowed. Command not found",
      "Command ssh_discover_hosts not allowed by ACL",
    ]) {
      resetDesktopSshSupportForTest()
      mocks.tauriInvoke.mockRejectedValueOnce(new Error(msg))
      await expectDiscover({ sshAvailable: false, hosts: [], unsupported: true })
      mocks.tauriInvoke.mockClear()
      await expectDiscover({ sshAvailable: false, hosts: [], unsupported: true })
      expect(mocks.tauriInvoke).not.toHaveBeenCalled()
    }
    resetDesktopSshSupportForTest()
    mocks.tauriInvoke.mockRejectedValueOnce(new Error("transient io failure"))
    await expectDiscover({ sshAvailable: false, hosts: [] })
  })

  it("forwards prepare/activate via Tauri v2 Channel and emits 0-PII machine.ssh_enroll telemetry", async () => {
    const received: SshPairProgressEvent[] = []
    mocks.tauriInvoke.mockImplementationOnce(async (_cmd, args) => {
      const ch = (args as { onProgress: FakeChannel<unknown> }).onProgress
      ch.onmessage({ runId: "run_1", stage: "connect", status: "ok" })
      ch.onmessage({ runId: "run_1", stage: "install", status: "running" })
      ch.onmessage(null)
      return { ok: true, runId: "run_1" }
    })
    const prepared = await prepareSshRemotePair(
      { target: "prod-gpu-01", user: "ubuntu", port: 2222, runId: "run_1", machineId: "cm_old" },
      (evt) => received.push(evt),
    )
    expect(prepared.ok).toBe(true)
    expect(received).toEqual([
      { runId: "run_1", stage: "connect", status: "ok" },
      { runId: "run_1", stage: "install", status: "running" },
    ])
    expect(mocks.tauriInvoke).toHaveBeenLastCalledWith("ssh_remote_pair_prepare", expect.objectContaining({
      target: "prod-gpu-01", user: "ubuntu", port: 2222, runId: "run_1",
      machineId: "cm_old", onProgress: expect.any(FakeChannel),
    }))
    vi.stubGlobal("window", {})
    mocks.tauriInvoke.mockResolvedValueOnce({ ok: true, runId: "run_1" })
    await activateSshRemotePair({ runId: "run_1", machineKey: TOKEN, machineId: "cm_old" })
    expect(mocks.tauriInvoke.mock.calls.at(-1)?.[1]).toMatchObject({ machineId: "cm_old", serverUrl: undefined })

    mocks.isLocalServiceEnvironment.mockReturnValue(true)
    vi.stubGlobal("location", { origin: "http://localhost:3001" })
    mocks.tauriInvoke.mockResolvedValueOnce({ ok: true, runId: "run_2" })
    await activateSshRemotePair({ runId: "run_2", machineKey: TOKEN })
    expect(mocks.tauriInvoke.mock.calls.at(-1)?.[1]).toMatchObject({ serverUrl: "http://localhost:3001" })

    trackSshEnrollEvent({ source: "ssh_config", outcome: "error", errorCode: "host_key_changed", durationMs: 123.7 })
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "operation", name: "machine.ssh_enroll", surface: "pair_sheet",
      target: "ssh_config", outcome: "error", errorCode: "host_key_changed", durationMs: 124,
    })
    trackSshEnrollEvent({ source: "manual", outcome: "ok" })
    expect(mocks.trackAnalyticsEvent).toHaveBeenLastCalledWith({
      kind: "operation", name: "machine.ssh_enroll", surface: "pair_sheet", target: "manual", outcome: "ok",
    })
  })
})
