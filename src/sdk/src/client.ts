import { createBotsDomain } from "./domains/bots"
import { createMachinesDomain } from "./domains/machines"
import { createMeDomain } from "./domains/me"
import { createScheduleDomain } from "./domains/schedule"
import {
  cookieAuth,
  createAlookTransport,
  tokenAuth,
  type AlookTransport,
  type AlookTransportOptions,
} from "./transport"

export type AlookClientOptions = AlookTransportOptions & {
  token?: string | (() => string)
  transport?: AlookTransport
}

export function createAlookClient(options: AlookClientOptions = {}) {
  const auth = options.auth ?? (options.token !== undefined ? tokenAuth(options.token) : cookieAuth())
  const transport = options.transport ?? createAlookTransport({
    baseUrl: options.baseUrl,
    auth,
    fetch: options.fetch,
    hooks: options.hooks,
  })
  return {
    transport,
    me: createMeDomain(transport),
    bots: createBotsDomain(transport),
    machines: createMachinesDomain(transport),
    schedule: createScheduleDomain(transport),
  }
}

export type AlookClient = ReturnType<typeof createAlookClient>
