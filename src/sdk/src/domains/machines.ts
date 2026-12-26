import type { MachineAccountsOperation } from "@alook/shared"
import type { AlookRequestOptions, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BASE = "/api/community/machines"
const machine = (id: string) => `${BASE}/${enc(id)}`

export function createMachinesDomain(t: AlookTransport) {
  return {
    list: <T = unknown>(view: "list" | "observations" = "list", opts?: AlookRequestOptions) =>
      t.get<T>(BASE, { ...opts, query: { view } }),
    get: <T = unknown>(machineId: string, opts?: AlookRequestOptions) => t.get<T>(machine(machineId), opts),
    pair: <T = { tokenId: string; expiresAt: string; wsPort?: number; selfHosted?: boolean }>(opts?: AlookRequestOptions) =>
      t.post<T>(`${BASE}/pair`, undefined, opts),
    reconnect: <T = { tokenId: string; expiresAt: string; wsPort?: number; selfHosted?: boolean }>(
      machineId: string,
      opts?: AlookRequestOptions,
    ) => t.post<T>(`${machine(machineId)}/reconnect`, undefined, opts),
    delete: (machineId: string, opts?: AlookRequestOptions) => t.delete<void>(machine(machineId), opts),
    stop: (machineId: string, opts?: AlookRequestOptions) => t.post<void>(`${machine(machineId)}/stop`, undefined, opts),
    refresh: (machineId: string, opts?: AlookRequestOptions) => t.post<void>(`${machine(machineId)}/refresh`, undefined, opts),
    resetAgents: (machineId: string, opts?: AlookRequestOptions) =>
      t.post<{ dispatched: number }>(`${machine(machineId)}/reset-agents`, undefined, opts),
    updateDaemon: (machineId: string, opts?: AlookRequestOptions) =>
      t.post<{ dispatched: true }>(`${machine(machineId)}/update`, undefined, opts),
    updateRuntime: (machineId: string, runtimeId: string, opts?: AlookRequestOptions) =>
      t.post<{ readonly dispatched?: boolean }>(`${machine(machineId)}/runtimes/${enc(runtimeId)}/update`, undefined, opts),
    getLatestRuntimeVersions: <T = unknown>(opts?: AlookRequestOptions) =>
      t.get<T>("/api/community/runtimes/latest-versions", opts),
    discoverModels: <
      T = { requestId: string; machineId: string; backendId: string; source: string; observedAt: string; result: unknown },
    >(
      machineId: string,
      input: { requestId: string; runtimeId: string; refresh?: boolean; wait?: boolean },
      opts?: AlookRequestOptions,
    ) =>
      t.post<T>(
        `${machine(machineId)}/discover-models`,
        { requestId: input.requestId, runtimeId: input.runtimeId, ...(input.refresh ? { refresh: true } : {}) },
        { ...opts, ...(input.wait ? { query: { wait: "1" } } : {}) },
      ),
    runAccountsOperation: (machineId: string, requestId: string, operation: MachineAccountsOperation, opts?: AlookRequestOptions) =>
      t.post<unknown>(`${machine(machineId)}/accounts`, { requestId, operation }, opts),
  }
}

export type AlookMachinesDomain = ReturnType<typeof createMachinesDomain>
