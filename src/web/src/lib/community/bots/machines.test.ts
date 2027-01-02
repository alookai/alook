import { afterEach, describe, expect, it, vi } from "vitest"
import { CancelledError } from "@tanstack/react-query"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { communityKeys } from "@/lib/query-keys"
import {
  captureMachinesPublication,
  firstOnlineMachineWithoutHealthyRuntime,
  hasHealthyRuntime,
  lastBotAgentStorageKey,
  needsAgentOnOnlineMachines,
  pickPreferredRuntimeSelection,
  preferredHealthyRuntimeId,
  publishMachines,
  readLastBotAgentPreferences,
  resolveSavedRuntimeCombo,
  saveLastBotAgentSelection,
  selectRuntimeWithSavedCombo,
  type BotRuntimeOption,
} from "./machines"
import { retireCommunityAccount } from "../account-cache-lifecycle"
import type { MachinesResponse } from "@/hooks/community/use-machines"

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, resolve }
}

const machine = {
  id: "m1", hostname: "host", displayName: "Machine", platform: "darwin", arch: "arm64",
  osRelease: "24", daemonVersion: "0.1", status: "offline" as const, lastSeenAt: null,
  availableRuntimes: [], createdAt: "2026-07-03T00:00:00.000Z", updatedAt: "2026-07-03T00:00:00.000Z",
}

describe("machine native Query publication", () => {
  it("cancels an already decoded late API result before applying WS data", async () => {
    const { client } = await createCommunityQueryOwner()
    const key = communityKeys.machines()
    client.setQueryData<MachinesResponse>(key, { machines: [machine], complete: true })
    const decoded = deferred<MachinesResponse>()
    let signal!: AbortSignal
    const request = client.query({ queryKey: key, staleTime: 0, queryFn: async (context) => {
      signal = context.signal
      return decoded.promise
    } }).catch((error: unknown) => error)
    const original = captureMachinesPublication(client)
    decoded.resolve({ machines: [{ ...machine, displayName: "Old decoded API" }], complete: true })
    await publishMachines(client, original, (current) => ({
      ...current,
      complete: current?.complete ?? true,
      machines: [{ ...machine, status: "online", displayName: "WS" }],
    }))
    expect((await request) instanceof CancelledError).toBe(true)
    expect(signal.aborted).toBe(true)
    expect(client.getQueryData<MachinesResponse>(key)?.machines[0]).toMatchObject({ status: "online", displayName: "WS" })
  })

  it("preserves consecutive publication order and permits a later full quota read", async () => {
    const { client } = await createCommunityQueryOwner()
    const key = communityKeys.machines()
    client.setQueryData<MachinesResponse>(key, { machines: [machine], complete: true })
    const decoded = deferred<MachinesResponse>()
    const old = client.query({ queryKey: key, staleTime: 0, queryFn: () => decoded.promise }).catch((error: unknown) => error)
    const first = publishMachines(client, captureMachinesPublication(client), (current) => ({
      ...current,
      complete: current?.complete ?? true,
      machines: [{ ...machine, displayName: "First" }],
    }))
    await Promise.resolve()
    await Promise.resolve()
    const second = publishMachines(client, captureMachinesPublication(client), (current) => ({
      ...current,
      complete: current?.complete ?? true,
      machines: current!.machines.map((row) => ({ ...row, displayName: row.displayName + " Second" })),
    }))
    await Promise.all([first, second])
    expect(client.getQueryData<MachinesResponse>(key)?.machines[0].displayName).toBe("First Second")
    decoded.resolve({ machines: [machine], complete: true })
    expect((await old) instanceof CancelledError).toBe(true)
    const complete: MachinesResponse = {
      machines: [{ ...machine, displayName: "First Second", quota: [{ scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "codex" }, capability: "supported", runtimeState: "healthy", snapshot: { status: "pending" } }] }],
      machineCapacity: { plan: { id: "house", displayName: "House" }, isFounder: true, limit: 10, ownedCount: 1, onlineCount: 0 },
      complete: true,
    }
    await client.query({ queryKey: key, staleTime: 0, queryFn: async () => complete })
    expect(client.getQueryData(key)).toEqual(complete)
  })

  it("does not publish into a replacement Query with the same key", async () => {
    const { client } = await createCommunityQueryOwner()
    const key = communityKeys.machines()
    client.setQueryData(key, { machines: [machine], complete: true })
    const original = captureMachinesPublication(client)
    const write = publishMachines(client, original, () => ({ machines: [], complete: true }))
    client.removeQueries({ queryKey: key, exact: true })
    const replacement = { machines: [{ ...machine, id: "replacement" }], complete: true }
    client.setQueryData(key, replacement)
    expect(await write).toBe(false)
    expect(client.getQueryData(key)).toEqual(replacement)
  })

  it("rejects publication after the original account retires", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const original = captureMachinesPublication(client)
    const write = publishMachines(client, original, () => ({ machines: [machine], complete: true }))
    retireCommunityAccount(registry)
    await expect(write).rejects.toMatchObject({ name: "AbortError" })
    expect(client.getQueryData(communityKeys.machines())).toBeUndefined()
  })
})

describe("healthy runtime and needs-agent machine helpers", () => {
  it("evaluates hasHealthyRuntime strictly and fail-closed", () => {
    expect(hasHealthyRuntime(null)).toBe(false)
    expect(hasHealthyRuntime(undefined)).toBe(false)
    expect(hasHealthyRuntime({ ...machine, availableRuntimes: undefined })).toBe(false)
    expect(hasHealthyRuntime({ ...machine, availableRuntimes: [] })).toBe(false)
    expect(hasHealthyRuntime({
      ...machine,
      availableRuntimes: [{ id: "claude", status: "unhealthy", lastError: "missing" }],
    })).toBe(false)
    expect(hasHealthyRuntime({
      ...machine,
      availableRuntimes: ["claude"] as unknown as typeof machine.availableRuntimes,
    })).toBe(true)
    expect(hasHealthyRuntime({
      ...machine,
      availableRuntimes: [
        { id: "claude", status: "unhealthy", lastError: "missing" },
        { id: "codex-cli", status: "healthy" },
      ],
    })).toBe(true)
  })

  it("detects needsAgentOnOnlineMachines only when online machines are hydrated with zero healthy runtimes", () => {
    const onlineEmpty = { ...machine, id: "m-online-empty", status: "online" as const, availableRuntimes: [] }
    const onlineUnhealthy = {
      ...machine,
      id: "m-online-unhealthy",
      status: "online" as const,
      availableRuntimes: [{ id: "claude", status: "unhealthy" as const, lastError: "not_installed" }],
    }
    const onlineUnhydrated = {
      ...machine,
      id: "m-online-unhydrated",
      status: "online" as const,
      availableRuntimes: undefined,
    }
    const onlineHealthy = {
      ...machine,
      id: "m-online-healthy",
      status: "online" as const,
      availableRuntimes: [{ id: "claude", status: "healthy" as const }],
    }
    const offlineEmpty = { ...machine, id: "m-offline", status: "offline" as const, availableRuntimes: [] }

    expect(needsAgentOnOnlineMachines([])).toBe(false)
    expect(needsAgentOnOnlineMachines([offlineEmpty])).toBe(false)
    expect(needsAgentOnOnlineMachines([onlineUnhydrated])).toBe(false)
    expect(needsAgentOnOnlineMachines([onlineEmpty, onlineUnhydrated])).toBe(false)
    expect(needsAgentOnOnlineMachines([onlineEmpty, onlineHealthy])).toBe(false)
    expect(needsAgentOnOnlineMachines([onlineEmpty])).toBe(true)
    expect(needsAgentOnOnlineMachines([onlineUnhealthy])).toBe(true)
    expect(needsAgentOnOnlineMachines([offlineEmpty, onlineEmpty])).toBe(true)
    expect(firstOnlineMachineWithoutHealthyRuntime([offlineEmpty, onlineEmpty])?.id).toBe(
      "m-online-empty",
    )
    expect(firstOnlineMachineWithoutHealthyRuntime([offlineEmpty, onlineHealthy])).toBeNull()
  })
})

function stubLocalStorage(overrides?: Partial<Storage>) {
  const store = new Map<string, string>()
  const storage: Storage = {
    get length() { return store.size },
    clear: () => store.clear(),
    key: (index) => [...store.keys()][index] ?? null,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => { store.set(key, String(value)) },
    removeItem: (key) => { store.delete(key) },
    ...overrides,
  }
  vi.stubGlobal("window", { localStorage: storage })
  return { store, storage }
}

describe("last selected bot agent preferences", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("is SSR-safe when window is undefined and ignores blank account/runtime ids", () => {
    expect(readLastBotAgentPreferences("acct-1")).toEqual({})
    expect(() => saveLastBotAgentSelection("acct-1", "codex-cli", { model: "gpt-5.4" })).not.toThrow()

    const { store } = stubLocalStorage()
    expect(readLastBotAgentPreferences("")).toEqual({})
    saveLastBotAgentSelection("", "codex-cli", { model: "gpt-5.4" })
    saveLastBotAgentSelection("acct-1", "   ", { model: "gpt-5.4" })
    expect(store.size).toBe(0)
  })

  it("persists per-agent combos per account, preserves sibling runtimes, and isolates accounts", () => {
    stubLocalStorage()
    expect(lastBotAgentStorageKey("acct/a b")).toBe("community:lastBotAgent:acct%2Fa%20b")

    saveLastBotAgentSelection("acct-a", "codex-cli", { model: " gpt-5.4 ", reasoningEffort: "high" })
    saveLastBotAgentSelection("acct-a", "claude", { model: "claude-opus-4-5", reasoningEffort: "medium" })
    saveLastBotAgentSelection("acct-b", "claude", { model: "claude-sonnet-4-5", reasoningEffort: "low" })

    expect(readLastBotAgentPreferences("acct-a")).toEqual({
      lastRuntime: "claude",
      byRuntime: {
        "codex-cli": { model: "gpt-5.4", reasoningEffort: "high" },
        claude: { model: "claude-opus-4-5", reasoningEffort: "medium" },
      },
    })
    expect(readLastBotAgentPreferences("acct-b")).toEqual({
      lastRuntime: "claude",
      byRuntime: {
        claude: { model: "claude-sonnet-4-5", reasoningEffort: "low" },
      },
    })
  })

  it("tolerates malformed JSON, non-object entries, and storage read/write throws", () => {
    const { store } = stubLocalStorage()
    const key = lastBotAgentStorageKey("acct-1")
    store.set(key, "{not-json")
    expect(readLastBotAgentPreferences("acct-1")).toEqual({})

    store.set(key, JSON.stringify(["unexpected-array"]))
    expect(readLastBotAgentPreferences("acct-1")).toEqual({})

    store.set(key, JSON.stringify({
      lastRuntime: "   ",
      byRuntime: {
        "": { model: "x" },
        bad: "not-an-object",
        good: { model: "gpt-5.4", reasoningEffort: "  " },
      },
    }))
    expect(readLastBotAgentPreferences("acct-1")).toEqual({
      byRuntime: { good: { model: "gpt-5.4", reasoningEffort: null } },
    })

    stubLocalStorage({
      getItem: () => { throw new Error("blocked") },
      setItem: () => { throw new Error("quota") },
    })
    expect(readLastBotAgentPreferences("acct-1")).toEqual({})
    expect(() => saveLastBotAgentSelection("acct-1", "claude", { model: null })).not.toThrow()
  })

  it("picks preferred healthy runtime and validates saved model/effort against catalog", () => {
    stubLocalStorage()
    const options: BotRuntimeOption[] = [
      {
        id: "claude",
        unhealthy: false,
        reasoning: {
          catalogOrigin: "native_report",
          updateMode: "live_next_turn",
          models: [
            { id: "claude-opus-4-5", supportedReasoningEfforts: [{ value: "medium" }] },
          ],
        },
      },
      { id: "codex-cli", unhealthy: false },
      { id: "cursor", unhealthy: true },
    ]

    expect(preferredHealthyRuntimeId(options, "codex-cli")).toBe("codex-cli")
    expect(preferredHealthyRuntimeId(options, "cursor")).toBe("claude")
    expect(preferredHealthyRuntimeId(options, "missing")).toBe("claude")
    expect(preferredHealthyRuntimeId([{ id: "cursor", unhealthy: true }], "cursor")).toBe("")

    expect(resolveSavedRuntimeCombo(options, "claude", {})).toEqual({
      model: null,
      reasoningEffort: null,
    })
    expect(resolveSavedRuntimeCombo(options, "claude", {
      byRuntime: { claude: { model: "claude-opus-4-5", reasoningEffort: "xhigh" } },
    })).toEqual({
      model: "claude-opus-4-5",
      reasoningEffort: null,
    })
    expect(resolveSavedRuntimeCombo(options, "claude", {
      byRuntime: { claude: { model: "--bad model", reasoningEffort: "medium" } },
    })).toEqual({
      model: null,
      reasoningEffort: "medium",
    })
    expect(resolveSavedRuntimeCombo(options, "codex-cli", {
      byRuntime: { "codex-cli": { model: "gpt-5.4", reasoningEffort: null } },
    })).toEqual({
      model: "gpt-5.4",
      reasoningEffort: null,
    })

    saveLastBotAgentSelection("acct-1", "claude", { model: "claude-opus-4-5", reasoningEffort: "medium" })
    expect(pickPreferredRuntimeSelection("acct-1", options)).toEqual({
      runtime: "claude",
      model: "claude-opus-4-5",
      reasoningEffort: "medium",
    })
    expect(pickPreferredRuntimeSelection("acct-1", [{ id: "cursor", unhealthy: true }])).toEqual({
      runtime: "",
      model: null,
      reasoningEffort: null,
    })

    saveLastBotAgentSelection("acct-1", "codex-cli", { model: "gpt-5.4", reasoningEffort: "high" })
    expect(selectRuntimeWithSavedCombo("acct-1", options, "claude")).toEqual({
      model: "claude-opus-4-5",
      reasoningEffort: "medium",
    })
    expect(readLastBotAgentPreferences("acct-1").lastRuntime).toBe("claude")
  })
})
