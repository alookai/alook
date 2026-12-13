import { queries, withD1Retry, type Database } from "@alook/shared"
import { createLogger } from "@alook/shared/logger"

const log = createLogger({ service: "api-bot-auth" })

export interface ApiResolvedBotActor {
  botUserId: string
  ownerUserId: string
  machineId: string
  isActive: boolean
}

export interface ApiResolveBotActorOptions {
  allowInactive?: boolean
}

const RETRY_OPTS = { route: "community-agent-runner-auth" }

function serviceUnavailable(): Response {
  return Response.json(
    { error: "database temporarily unavailable" },
    { status: 503, headers: { "Retry-After": "1" } },
  )
}

async function lookupOr503<T>(
  step: string,
  fn: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; response: Response }> {
  try {
    return { ok: true, value: await withD1Retry(fn, RETRY_OPTS) }
  } catch (err) {
    log.warn("d1_lookup_failed", {
      step,
      err: err instanceof Error ? err.message : String(err),
    })
    return { ok: false, response: serviceUnavailable() }
  }
}

export interface ApiResolvedWorkThreadMachineActor {
  userId: string
  ownerUserId: string
  machineId: string
  workThreadId: string
}

export async function resolveWorkThreadMachineActor(
  db: Database,
  rawToken: string,
  workThreadId: string,
): Promise<
  | { kind: "work_thread_machine"; actor: ApiResolvedWorkThreadMachineActor }
  | { kind: "error"; response: Response }
> {
  const credLookup = await lookupOr503("findActiveCredentialByBearer", () =>
    queries.communityMachine.findActiveCredentialByBearer(db, rawToken),
  )
  if (!credLookup.ok) return { kind: "error", response: credLookup.response }
  const cred = credLookup.value
  if (!cred) {
    return {
      kind: "error",
      response: Response.json({ error: "invalid machine key" }, { status: 401 }),
    }
  }

  const threadLookup = await lookupOr503("getWorkThreadByChannelId", () =>
    queries.communityWorkThread.getWorkThreadByChannelId(db, workThreadId),
  )
  if (!threadLookup.ok) return { kind: "error", response: threadLookup.response }
  const thread = threadLookup.value
  if (!thread || thread.ownerUserId !== cred.userId || thread.machineId !== cred.machineId) {
    return {
      kind: "error",
      response: Response.json({ error: "work thread not found" }, { status: 404 }),
    }
  }

  return {
    kind: "work_thread_machine",
    actor: {
      userId: cred.userId,
      ownerUserId: cred.userId,
      machineId: cred.machineId,
      workThreadId,
    },
  }
}

export async function resolveBotActor(
  db: Database,
  authHeader: string | null,
  options: ApiResolveBotActorOptions = {},
): Promise<
  | { kind: "bot"; actor: ApiResolvedBotActor }
  | { kind: "not_bot" }
  | { kind: "error"; response: Response }
> {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return { kind: "not_bot" }
  }
  const raw = authHeader.slice(7).trim()
  if (!raw.startsWith("crk_")) {
    return { kind: "not_bot" }
  }

  const rowLookup = await lookupOr503("findActiveAgentRunnerKeyByBearer", () =>
    queries.communityMachine.findActiveAgentRunnerKeyByBearer(db, raw),
  )
  if (!rowLookup.ok) return { kind: "error", response: rowLookup.response }
  const row = rowLookup.value
  if (!row) {
    return {
      kind: "error",
      response: Response.json({ error: "runner key revoked or unrecognized" }, { status: 401 }),
    }
  }

  const [botLookup, bindingLookup] = await Promise.all([
    lookupOr503("getUserInternal", () => queries.user.getUserInternal(db, row.agentId)),
    lookupOr503("getBotBinding", () => queries.communityBot.getBotBinding(db, row.agentId)),
  ])
  if (!botLookup.ok) return { kind: "error", response: botLookup.response }
  const botUser = botLookup.value
  if (!botUser || !botUser.isBot || botUser.deletedAt !== null) {
    return {
      kind: "error",
      response: Response.json({ error: "bot not found or inactive" }, { status: 401 }),
    }
  }

  if (!bindingLookup.ok) return { kind: "error", response: bindingLookup.response }
  const binding = bindingLookup.value
  if (!binding || binding.machineId !== row.machineId) {
    return {
      kind: "error",
      response: Response.json({ error: "bot binding mismatch" }, { status: 401 }),
    }
  }
  if (!binding.isActive && !options.allowInactive) {
    return {
      kind: "error",
      response: Response.json({ error: "bot binding mismatch" }, { status: 401 }),
    }
  }

  return {
    kind: "bot",
    actor: {
      botUserId: row.agentId,
      ownerUserId: row.userId,
      machineId: row.machineId,
      isActive: binding.isActive,
    },
  }
}

export async function resolveOwnedBotActor(
  db: Database,
  botId: string,
  ownerId: string,
  options: ApiResolveBotActorOptions = {},
): Promise<
  | { kind: "bot"; actor: ApiResolvedBotActor }
  | { kind: "error"; response: Response }
> {
  const lookup = await lookupOr503("getBotOwnedBy", () =>
    queries.communityBot.getBotOwnedBy(db, botId, ownerId),
  )
  if (!lookup.ok) return { kind: "error", response: lookup.response }
  const bot = lookup.value
  if (!bot) {
    return {
      kind: "error",
      response: Response.json({ error: "bot not found" }, { status: 404 }),
    }
  }
  if (!bot.machineId || (!bot.isActive && !options.allowInactive)) {
    return {
      kind: "error",
      response: Response.json({ error: "bot is inactive or has no machine binding" }, { status: 403 }),
    }
  }
  return {
    kind: "bot",
    actor: {
      botUserId: bot.id,
      ownerUserId: ownerId,
      machineId: bot.machineId,
      isActive: bot.isActive,
    },
  }
}
