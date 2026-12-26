import type { MachineAccountsOperation } from "@alook/shared"
import type { AlookRequestOptions, AlookTransport } from "../transport"

export type AlookPairMachineResult = {
  tokenId: string
  expiresAt: string
  wsPort?: number
  selfHosted?: boolean
}

export type AlookDiscoverModelsInput = {
  requestId: string
  runtimeId: string
  refresh?: boolean
  wait?: boolean
}

export type AlookDiscoverModelsResult = {
  requestId: string
  machineId: string
  backendId: string
  source: string
  observedAt: string
  result: unknown
}

export function createMachinesDomain(transport: AlookTransport) {
  return {
    list: <T = unknown>(view: "list" | "observations" = "list", options?: AlookRequestOptions) =>
      transport.get<T>("/api/community/machines", { ...options, query: { view } }),

    get: <T = unknown>(machineId: string, options?: AlookRequestOptions) =>
      transport.get<T>(`/api/community/machines/${encodeURIComponent(machineId)}`, options),

    pair: <T = AlookPairMachineResult>(options?: AlookRequestOptions) =>
      transport.post<T>("/api/community/machines/pair", undefined, options),

    reconnect: <T = AlookPairMachineResult>(machineId: string, options?: AlookRequestOptions) =>
      transport.post<T>(`/api/community/machines/${encodeURIComponent(machineId)}/reconnect`, undefined, options),

    delete: (machineId: string, options?: AlookRequestOptions) =>
      transport.delete<void>(`/api/community/machines/${encodeURIComponent(machineId)}`, options),

    stop: (machineId: string, options?: AlookRequestOptions) =>
      transport.post<void>(`/api/community/machines/${encodeURIComponent(machineId)}/stop`, undefined, options),

    refresh: (machineId: string, options?: AlookRequestOptions) =>
      transport.post<void>(`/api/community/machines/${encodeURIComponent(machineId)}/refresh`, undefined, options),

    resetAgents: (machineId: string, options?: AlookRequestOptions) =>
      transport.post<{ dispatched: number }>(
        `/api/community/machines/${encodeURIComponent(machineId)}/reset-agents`,
        undefined,
        options,
      ),

    updateDaemon: (machineId: string, options?: AlookRequestOptions) =>
      transport.post<{ dispatched: true }>(
        `/api/community/machines/${encodeURIComponent(machineId)}/update`,
        undefined,
        options,
      ),

    updateRuntime: (machineId: string, runtimeId: string, options?: AlookRequestOptions) =>
      transport.post<{ readonly dispatched?: boolean }>(
        `/api/community/machines/${encodeURIComponent(machineId)}/runtimes/${encodeURIComponent(runtimeId)}/update`,
        undefined,
        options,
      ),

    getLatestRuntimeVersions: <T = unknown>(options?: AlookRequestOptions) =>
      transport.get<T>("/api/community/runtimes/latest-versions", options),

    discoverModels: <T = AlookDiscoverModelsResult>(
      machineId: string,
      input: AlookDiscoverModelsInput,
      options?: AlookRequestOptions,
    ) => {
      const { wait, refresh, requestId, runtimeId } = input
      return transport.post<T>(
        `/api/community/machines/${encodeURIComponent(machineId)}/discover-models`,
        {
          requestId,
          runtimeId,
          ...(refresh ? { refresh: true } : {}),
        },
        {
          ...options,
          ...(wait ? { query: { wait: "1" } } : {}),
        },
      )
    },

    /** Cookie-session-only (`requireCookieHumanAuth`). Dispatches async machine accounts RPC (202). */
    runAccountsOperation: (
      machineId: string,
      requestId: string,
      operation: MachineAccountsOperation,
      options?: AlookRequestOptions,
    ) =>
      transport.post<unknown>(
        `/api/community/machines/${encodeURIComponent(machineId)}/accounts`,
        { requestId, operation },
        options,
      ),
  }
}

export type AlookMachinesDomain = ReturnType<typeof createMachinesDomain>
