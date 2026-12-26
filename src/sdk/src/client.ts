import { createAutomationDomain } from "./domains/automation"
import { createBillingDomain } from "./domains/billing"
import { createBotsDomain } from "./domains/bots"
import { createChannelsDomain } from "./domains/channels"
import { createFriendsDomain } from "./domains/friends"
import { createInvitesDomain } from "./domains/invites"
import { createMachinesDomain } from "./domains/machines"
import { createMeDomain } from "./domains/me"
import { createMemesDomain } from "./domains/memes"
import { createMessagesDomain } from "./domains/messages"
import { createPagesDomain } from "./domains/pages"
import { createScheduleDomain } from "./domains/schedule"
import { createServersDomain } from "./domains/servers"
import { createUsersDomain } from "./domains/users"
import { createAlookState, type AlookStateOptions } from "./state"
import { createAlookStream, type AlookClientStreamOptions } from "./stream"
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
  const client = {
    transport,
    me: createMeDomain(transport),
    bots: createBotsDomain(transport),
    machines: createMachinesDomain(transport),
    schedule: createScheduleDomain(transport),
    servers: createServersDomain(transport),
    channels: createChannelsDomain(transport),
    messages: createMessagesDomain(transport),
    friends: createFriendsDomain(transport),
    users: createUsersDomain(transport),
    pages: createPagesDomain(transport),
    invites: createInvitesDomain(transport),
    billing: createBillingDomain(transport),
    memes: createMemesDomain(transport),
    automation: createAutomationDomain(transport),
    createStream: (streamOptions: AlookClientStreamOptions = {}) =>
      createAlookStream({ ...streamOptions, transport }),
  }
  return {
    ...client,
    createState: (stateOptions: AlookStateOptions = {}) => createAlookState(client, stateOptions),
  }
}

export type AlookClient = ReturnType<typeof createAlookClient>
