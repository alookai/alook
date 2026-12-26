import type { MachineAccountsOperation } from "@alook/shared"
import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BASE = "/api/community/machines"
const machine = (id: string) => `${BASE}/${enc(id)}`

type MachinePairResponse = {
  tokenId: string
  expiresAt: string
  wsPort?: number
  selfHosted?: boolean
}

type DiscoverModelsResponse = {
  requestId: string
  machineId: string
  backendId: string
  source: string
  observedAt: string
  result: unknown
}

export function createMachinesDomain(t: AlookTransport) {
  return {
    list: <T = unknown>(view: "list" | "observations" = "list", opts?: Opts) =>
      t.get<T>(BASE, { ...opts, query: { view } }),
    get: <T = unknown>(id: string, opts?: Opts) => t.get<T>(machine(id), opts),
    pair: <T = MachinePairResponse>(opts?: Opts) => t.post<T>(`${BASE}/pair`, undefined, opts),
    reconnect: <T = MachinePairResponse>(id: string, opts?: Opts) =>
      t.post<T>(`${machine(id)}/reconnect`, undefined, opts),
    delete: (id: string, opts?: Opts) => t.delete<void>(machine(id), opts),
    stop: (id: string, opts?: Opts) => t.post<void>(`${machine(id)}/stop`, undefined, opts),
    refresh: (id: string, opts?: Opts) => t.post<void>(`${machine(id)}/refresh`, undefined, opts),
    resetAgents: (id: string, opts?: Opts) =>
      t.post<{ dispatched: number }>(`${machine(id)}/reset-agents`, undefined, opts),
    updateDaemon: (id: string, opts?: Opts) =>
      t.post<{ dispatched: true }>(`${machine(id)}/update`, undefined, opts),
    updateRuntime: (id: string, runtimeId: string, opts?: Opts) =>
      t.post<{ readonly dispatched?: boolean }>(`${machine(id)}/runtimes/${enc(runtimeId)}/update`, undefined, opts),
    getLatestRuntimeVersions: <T = unknown>(opts?: Opts) => t.get<T>("/api/community/runtimes/latest-versions", opts),
    discoverModels: <T = DiscoverModelsResponse>(
      id: string,
      input: { requestId: string; runtimeId: string; refresh?: boolean; wait?: boolean },
      opts?: Opts,
    ) => t.post<T>(
      `${machine(id)}/discover-models`,
      { requestId: input.requestId, runtimeId: input.runtimeId, ...(input.refresh ? { refresh: true } : {}) },
      { ...opts, ...(input.wait ? { query: { wait: "1" } } : {}) },
    ),
    runAccountsOperation: (id: string, requestId: string, operation: MachineAccountsOperation, opts?: Opts) =>
      t.post<unknown>(`${machine(id)}/accounts`, { requestId, operation }, opts),
  }
}

export type AlookMachinesDomain = ReturnType<typeof createMachinesDomain>
