import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { createLogger } from "@alook/shared/logger"
import { apiErrorResponse } from "./api-error"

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
      err: err instanceof Error ? err : String(err),
    })
    return { ok: false, response: serviceUnavailable() }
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
      response: apiErrorResponse(401, "runner_key_invalid", "runner key revoked or unrecognized"),
    }
  }

  const { botUser, binding } = row
  if (!botUser || !botUser.isBot || botUser.deletedAt !== null) {
    return {
      kind: "error",
      response: apiErrorResponse(401, "bot_auth_inactive", "bot not found or inactive"),
    }
  }

  if (!binding || binding.machineId !== row.machineId) {
    return {
      kind: "error",
      response: apiErrorResponse(401, "bot_binding_mismatch", "bot binding mismatch"),
    }
  }
  if (!binding.isActive && !options.allowInactive) {
    return {
      kind: "error",
      response: apiErrorResponse(401, "bot_binding_mismatch", "bot binding mismatch"),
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
      response: apiErrorResponse(404, "bot_not_found", "bot not found"),
    }
  }
  if (!bot.machineId || (!bot.isActive && !options.allowInactive)) {
    return {
      kind: "error",
      response: apiErrorResponse(
        403,
        "bot_inactive_or_unbound",
        "bot is inactive or has no machine binding",
      ),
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
