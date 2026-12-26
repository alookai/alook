import { createBotsDomain, type AlookBotsDomain } from "./domains/bots"
import { createMachinesDomain, type AlookMachinesDomain } from "./domains/machines"
import { createMeDomain, type AlookMeDomain } from "./domains/me"
import { createScheduleDomain, type AlookScheduleDomain } from "./domains/schedule"
import { createAlookStream, type AlookStream, type AlookStreamOptions, type AlookStreamTokenResult } from "./stream"
import {
  cookieAuth,
  createAlookTransport,
  tokenAuth,
  type AlookAuthAdapter,
  type AlookTransport,
  type AlookTransportHooks,
} from "./transport"

export type AlookClientOptions = {
  baseUrl?: string
  token?: string | (() => string)
  auth?: AlookAuthAdapter
  fetch?: typeof fetch
  hooks?: AlookTransportHooks
  transport?: AlookTransport
  stream?: Omit<AlookStreamOptions, "baseUrl" | "getToken"> & {
    baseUrl?: string
    getToken?: AlookStreamOptions["getToken"]
  }
}

export type AlookClient = {
  readonly transport: AlookTransport
  readonly me: AlookMeDomain
  readonly bots: AlookBotsDomain
  readonly machines: AlookMachinesDomain
  readonly schedule: AlookScheduleDomain
  createStream(overrides?: Partial<AlookStreamOptions>): AlookStream
}

export function createAlookClient(options: AlookClientOptions = {}): AlookClient {
  const auth = options.auth ?? (options.token ? tokenAuth(options.token) : cookieAuth())
  const transport = options.transport ?? createAlookTransport({
    baseUrl: options.baseUrl,
    auth,
    fetch: options.fetch,
    hooks: options.hooks,
  })

  const defaultGetToken: AlookStreamOptions["getToken"] = async ({ refresh, signal }) =>
    transport.get<AlookStreamTokenResult>(refresh ? "/api/ws/token?refresh=1" : "/api/ws/token", { signal })

  return {
    transport,
    me: createMeDomain(transport),
    bots: createBotsDomain(transport),
    machines: createMachinesDomain(transport),
    schedule: createScheduleDomain(transport),
    createStream(overrides?: Partial<AlookStreamOptions>): AlookStream {
      const streamBaseUrl = overrides?.baseUrl ?? options.stream?.baseUrl ?? options.baseUrl
      if (!streamBaseUrl) {
        throw new Error("Alook stream requires a baseUrl")
      }
      return createAlookStream({
        ...options.stream,
        ...overrides,
        baseUrl: streamBaseUrl,
        getToken: overrides?.getToken ?? options.stream?.getToken ?? defaultGetToken,
      })
    },
  }
}
