import { createBotsDomain } from "./domains/bots"
import { createChannelsDomain } from "./domains/channels"
import { createFriendsDomain } from "./domains/friends"
import { createInvitesDomain } from "./domains/invites"
import { createMachinesDomain } from "./domains/machines"
import { createMeDomain } from "./domains/me"
import { createMessagesDomain } from "./domains/messages"
import { createPagesDomain } from "./domains/pages"
import { createScheduleDomain } from "./domains/schedule"
import { createServersDomain } from "./domains/servers"
import { createWorkspaceDomain } from "./domains/workspace"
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
    servers: createServersDomain(transport),
    channels: createChannelsDomain(transport),
    messages: createMessagesDomain(transport),
    friends: createFriendsDomain(transport),
    pages: createPagesDomain(transport),
    invites: createInvitesDomain(transport),
    workspace: createWorkspaceDomain(transport),
  }
}

export type AlookClient = ReturnType<typeof createAlookClient>
