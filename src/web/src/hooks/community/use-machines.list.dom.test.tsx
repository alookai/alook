import { machineResourceFixture } from "@/test/community-resource-fixtures"
import { createElement, type PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { communityKeys } from "@/lib/query-keys"
import { captureMachinesPublication, publishMachines } from "@/lib/community/bots/machines"
import { handleMachineUpdated } from "@/lib/community/ws/presence-machine-events"
import {
  rememberActiveOwnerUserId,
  resetOwnerStubForTest,
  setAccountProtectionEnabled,
} from "@/lib/owner-auth/egress-stub"
import { useMachines, type MachinesResponse } from "./use-machines"

const load = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => load(...args) }))
beforeEach(() => { load.mockReset() })
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

describe("machine list primary readiness", () => {
  it("keeps a complete machine update instead of replacing it with an automatic old list read", async () => {
    const { client } = await createCommunityQueryOwner()
    const original = { id: "m1", hostname: "host", displayName: "Host", platform: "darwin", arch: "arm64", osRelease: "24", daemonVersion: "0.1.7", lastSeenAt: null, status: "online" as const, availableRuntimes: [], createdAt: "created", updatedAt: "updated" }
    load.mockImplementation((url: string) => Promise.resolve(url.endsWith("view=list") ? { machines: [original], complete: true } : { quotas: [] }))
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client }, children)
    const hook = renderHook(() => useMachines(), { wrapper })
    await waitFor(() => expect(hook.result.current.machines[0]?.daemonVersion).toBe("0.1.7"))
    await act(async () => handleMachineUpdated({ type: "community:machine.updated", machine: { ...original, daemonVersion: "0.1.53" } }, { queryClient: client }))
    await waitFor(() => expect(hook.result.current.isFetching).toBe(false))
    expect(hook.result.current.machines[0].daemonVersion).toBe("0.1.53")
    expect(load.mock.calls.filter(([url]) => url.endsWith("view=list"))).toHaveLength(1)
    hook.unmount()
  })

  it.each([false, true])("keeps restored capacity unknown until the live list arrives (empty=%s)", async (empty) => {
    const { client } = await createCommunityQueryOwner()
    const primary = deferred<MachinesResponse>()
    const machine = machineResourceFixture()
    const machineCapacity = { plan: { id: "free", displayName: "Free" }, isFounder: false, limit: 1, ownedCount: 1, onlineCount: 1 }
    client.setQueryData(communityKeys.machines(), { machines: empty ? [] : [machine], complete: true, observed: false, source: "restored_idb" })
    load.mockImplementation((url: string) => url.endsWith("view=list") ? primary.promise : Promise.resolve({ quotas: [], machineCapacity }))
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client }, children)
    const hook = renderHook(() => useMachines(), { wrapper })
    await waitFor(() => expect(client.getQueryData([...communityKeys.machines(), "observations"])).toMatchObject({ machineCapacity }))
    expect(hook.result.current.isLoading).toBe(false)
    expect(hook.result.current.data?.machineCapacity).toBeUndefined()
    await act(async () => primary.resolve({ machines: [{ ...machine, status: "online" }], complete: true }))
    await waitFor(() => expect(hook.result.current.data?.machineCapacity).toMatchObject({ onlineCount: 1, ownedCount: 1 }))
    hook.unmount()
  })

  it("renders the actual list while optional observations wait or fail, and never recreates a removed machine", async () => {
    const { client } = await createCommunityQueryOwner()
    const optional = deferred<{ quotas: Array<{ machineId: string; quota: [] }> }>()
    load.mockImplementation((url: string) => url.endsWith("view=list") ? Promise.resolve({ machines: [machineResourceFixture()], complete: true }) : optional.promise)
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client }, children)
    const hook = renderHook(() => useMachines(), { wrapper })
    await waitFor(() => expect(hook.result.current.machines.map(row => row.id)).toEqual(["m1"]))
    expect(hook.result.current.isLoading).toBe(false)
    expect(hook.result.current.data?.machineCapacity).toBeUndefined()
    expect(hook.result.current.capacityPending).toBe(true)
    expect(client.getQueryData(communityKeys.machines())).not.toHaveProperty("quotas")
    await act(async () => { await publishMachines(client, captureMachinesPublication(client), current => current ? ({ ...current, machines: [] }) : undefined) })
    await act(async () => optional.resolve({ quotas: [{ machineId: "m1", quota: [] }] }))
    await waitFor(() => expect(hook.result.current.machines).toEqual([]))
    expect(client.getQueryData(communityKeys.machines())).toMatchObject({ machines: [] })
    hook.unmount()
  })

  it("retains a confirmed empty list when only quota fails", async () => {
    const { client } = await createCommunityQueryOwner()
    load.mockImplementation((url: string) => url.endsWith("view=list") ? Promise.resolve({ machines: [], complete: true }) : Promise.reject(new Error("quota unavailable")))
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client }, children)
    const hook = renderHook(() => useMachines(), { wrapper })
    await waitFor(() => expect(hook.result.current.isSuccess).toBe(true))
    expect(hook.result.current.isError).toBe(false)
    expect(hook.result.current.machines).toEqual([])
    expect(load.mock.calls.map(([url]) => url)).toEqual(["/api/community/machines?view=list", "/api/community/machines?view=observations"])
    hook.unmount()
  })
  it("merges observed quota only into its matching live row and preserves unmatched rows", async () => {
    const { client } = await createCommunityQueryOwner()
    const primary = deferred<MachinesResponse>()
    const first = { lastSeenAt: null, availableRuntimes: [], id: "m1", hostname: "one", displayName: "One", platform: "darwin", arch: "arm64", osRelease: "24", daemonVersion: "0.1.53", status: "online" as const, createdAt: "created", updatedAt: "updated" }
    const second = { ...first, id: "m2", hostname: "two", status: "offline" as const }
    const quota: [] = []
    load.mockImplementation((url: string) => url.endsWith("view=list") ? primary.promise
      : Promise.resolve({ quotas: [{ machineId: "m1", quota }, { machineId: "removed", quota: [] }] }))
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client }, children)
    const hook = renderHook(() => useMachines(), { wrapper })
    await waitFor(() => expect(client.getQueryData([...communityKeys.machines(), "observations"])).toMatchObject({ quotas: [{ machineId: "m1", quota }, { machineId: "removed", quota: [] }] }))
    expect(hook.result.current.machines).toEqual([])
    expect(hook.result.current.isPending).toBe(true)
    await act(async () => primary.resolve({ machines: [first, second], complete: true }))
    await waitFor(() => expect(hook.result.current.machines[0]).toHaveProperty("quota", quota))
    expect(hook.result.current.machines.map(row => row.id)).toEqual(["m1", "m2"])
    expect(hook.result.current.machines[1]).toEqual(second)
    expect(hook.result.current.machines[1]).not.toHaveProperty("quota")
    expect(client.getQueryData<MachinesResponse>(communityKeys.machines())?.machines[0]).not.toHaveProperty("quota")
    hook.unmount()
  })

  it("refreshes machine ownerSecurity on version/online update ONLY when protection is enabled and not yet enforced", async () => {
    const base = {
      id: "m1", hostname: "host", displayName: "Host", platform: "darwin", arch: "arm64", osRelease: "24",
      daemonVersion: "0.1.7", lastSeenAt: null, status: "online" as const, availableRuntimes: [],
      createdAt: "created", updatedAt: "updated",
    }
    try {
      // 1. Protected + ownerSigEnforced !== true -> invalidates & refetches machines?view=list
      resetOwnerStubForTest()
      rememberActiveOwnerUserId("u_prot")
      setAccountProtectionEnabled("u_prot", true)
      const { client: c1 } = await createCommunityQueryOwner()
      const enforced = {
        ...base,
        daemonVersion: "0.1.53",
        ownerSecurity: { ownerSig: true, ownerSigEnforced: true, ownerMsgSig: true },
      }
      let listCalls = 0
      load.mockImplementation((url: string) => {
        if (!url.endsWith("view=list")) return Promise.resolve({ quotas: [] })
        listCalls += 1
        return Promise.resolve({ machines: [listCalls === 1 ? base : enforced], complete: true })
      })
      const w1 = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client: c1 }, children)
      const h1 = renderHook(() => useMachines(), { wrapper: w1 })
      await waitFor(() => expect(h1.result.current.machines[0]?.daemonVersion).toBe("0.1.7"))
      await act(async () => handleMachineUpdated(
        { type: "community:machine.updated", machine: { ...base, daemonVersion: "0.1.53" } },
        { queryClient: c1 },
      ))
      await waitFor(() => expect(h1.result.current.machines[0]?.ownerSecurity?.ownerSigEnforced).toBe(true))
      expect(listCalls).toBe(2)

      // 2. Protected + ALREADY ownerSigEnforced === true -> no extra refetch on subsequent version bump
      await act(async () => handleMachineUpdated(
        { type: "community:machine.updated", machine: { ...base, daemonVersion: "0.1.54" } },
        { queryClient: c1 },
      ))
      await waitFor(() => expect(h1.result.current.machines[0]?.daemonVersion).toBe("0.1.54"))
      expect(listCalls).toBe(2)
      h1.unmount()

      // 3. Unprotected (false) -> no extra refetch on version bump
      resetOwnerStubForTest()
      rememberActiveOwnerUserId("u_unprot")
      setAccountProtectionEnabled("u_unprot", false)
      load.mockReset()
      const { client: c2 } = await createCommunityQueryOwner()
      load.mockImplementation((url: string) =>
        Promise.resolve(url.endsWith("view=list") ? { machines: [base], complete: true } : { quotas: [] }),
      )
      const w2 = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client: c2 }, children)
      const h2 = renderHook(() => useMachines(), { wrapper: w2 })
      await waitFor(() => expect(h2.result.current.machines[0]?.daemonVersion).toBe("0.1.7"))
      await act(async () => handleMachineUpdated(
        { type: "community:machine.updated", machine: { ...base, daemonVersion: "0.1.55" } },
        { queryClient: c2 },
      ))
      await waitFor(() => expect(h2.result.current.machines[0]?.daemonVersion).toBe("0.1.55"))
      expect(load.mock.calls.filter(([url]) => url.endsWith("view=list"))).toHaveLength(1)
      h2.unmount()
    } finally {
      resetOwnerStubForTest()
    }
  })

})
