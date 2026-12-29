import {
  buildBotErrorEmbed,
  buildBotMemoryUpdateEmbed,
  classifyBotErrorAlert,
  formatBotErrorFallbackContent,
  formatBotMemoryUpdateFallbackContent,
  WS_EVENTS,
  type BotMemoryUpdatePayload,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import type { WsDurableContext } from "./internal"
import { notifyUserDO } from "./presence-typing"

const BOT_ERROR_CODE_WINDOW_MS = 60_000
const BOT_ERROR_CODE_MAX = 1
const BOT_ERROR_STORM_WINDOW_MS = 5 * 60_000
const BOT_ERROR_STORM_MAX = 5
const BOT_ERROR_TRANSIENT_WINDOW_MS = 10 * 60_000
const BOT_ERROR_TRANSIENT_MIN_CONSECUTIVE = 2
const BOT_ERROR_CASCADE_WINDOW_MS = 30_000
const BOT_ERROR_REPEAT_COOLDOWN_MS = 6 * 60 * 60_000
const BOT_ERROR_STATE_PREFIX = "bot-error-alert-state:"
const BOT_ERROR_MAX_TRACKED_SIGNATURES = 32

interface BotErrorAlertState {
  lastAlertAt?: number
  transientStreak?: {
    count: number
    lastAt: number
  }
  alertedSignatures?: Record<string, number>
}

const botStateLocks = new WeakMap<DurableObjectState, Map<string, Promise<unknown>>>()
const botAlertPresenceCache = new WeakMap<DurableObjectState, Map<string, "absent" | "present">>()

function getBotAlertPresenceMap(ctx: DurableObjectState): Map<string, "absent" | "present"> {
  let map = botAlertPresenceCache.get(ctx)
  if (!map) {
    map = new Map()
    botAlertPresenceCache.set(ctx, map)
  }
  return map
}

function botErrorStateKey(botId: string): string {
  return `${BOT_ERROR_STATE_PREFIX}${botId}`
}

async function withBotAlertLock<T>(
  ctx: DurableObjectState,
  botId: string,
  fn: () => Promise<T>,
): Promise<T> {
  let locks = botStateLocks.get(ctx)
  if (!locks) {
    locks = new Map()
    botStateLocks.set(ctx, locks)
  }
  const previous = locks.get(botId) ?? Promise.resolve()
  const next = previous.then(fn, fn)
  const settled = next.then(() => undefined, () => undefined)
  locks.set(botId, settled)
  try {
    return await next
  } finally {
    if (locks.get(botId) === settled) {
      locks.delete(botId)
    }
  }
}

function pruneSignatures(
  signatures: Record<string, number> | undefined,
  now: number,
): Record<string, number> {
  if (!signatures) return {}
  const active = Object.entries(signatures)
    .filter(([, ts]) => typeof ts === "number" && now - ts < BOT_ERROR_REPEAT_COOLDOWN_MS)
    .sort((a, b) => b[1] - a[1])
    .slice(0, BOT_ERROR_MAX_TRACKED_SIGNATURES)
  return Object.fromEntries(active)
}

export async function recordBotHealthyActivity(
  context: WsDurableContext,
  botId: string,
): Promise<void> {
  if (!botId) return
  const presence = getBotAlertPresenceMap(context.ctx)
  if (presence.get(botId) === "absent") return
  try {
    await withBotAlertLock(context.ctx, botId, async () => {
      if (presence.get(botId) === "absent") return
      const key = botErrorStateKey(botId)
      const existing = await context.ctx.storage.get<BotErrorAlertState>(key)
      if (!existing) {
        presence.set(botId, "absent")
        return
      }
      await context.ctx.storage.delete(key)
      presence.set(botId, "absent")
    })
  } catch {
  }
}

async function checkBotErrorRateLimit(
  env: Env,
  name: string,
  key: string,
  windowMs: number,
  max: number,
): Promise<boolean> {
  const doId = env.RATE_LIMIT_DO.idFromName(`${name}:${key}`)
  const stub = env.RATE_LIMIT_DO.get(doId)
  const response = await stub.fetch(
    new Request("http://internal/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ windowMs, max }),
    }),
  )
  if (!response.ok) {
    throw new Error(`rate limit check failed (${response.status})`)
  }
  const result = (await response.json()) as { allowed?: unknown }
  if (typeof result?.allowed !== "boolean") {
    throw new Error("rate limit check returned invalid payload")
  }
  return result.allowed
}

interface DeliverBotErrorDmAlertInput {
  ownerUserId: string
  botId: string
  botName: string
  botDiscriminator: string
  eventId: string | null
  scope: string | null
  code: string | null
  message: string
  model: string | null
  occurredAt: string
  notifyUser?: (userId: string, payload: unknown) => Promise<void>
}

export async function deliverBotErrorDmAlert(
  context: WsDurableContext,
  db: Database,
  input: DeliverBotErrorDmAlertInput,
): Promise<boolean> {
  try {
    if (!input.ownerUserId || !input.botId || input.ownerUserId === input.botId) {
      return false
    }
    const embed = buildBotErrorEmbed({
      botId: input.botId,
      eventId: input.eventId,
      scope: input.scope,
      code: input.code,
      message: input.message,
      model: input.model,
      occurredAt: input.occurredAt,
    })

    const classification = classifyBotErrorAlert(embed)
    if (classification.disposition === "suppress") {
      return false
    }

    const admitted = await withBotAlertLock(context.ctx, input.botId, async () => {
      const now = Date.now()
      const stateKey = botErrorStateKey(input.botId)
      const stored = (await context.ctx.storage.get<BotErrorAlertState>(stateKey)) ?? {}
      const signatures = pruneSignatures(stored.alertedSignatures, now)

      if (classification.disposition === "transient") {
        const previousStreak = stored.transientStreak
        const nextCount = previousStreak && now - previousStreak.lastAt < BOT_ERROR_TRANSIENT_WINDOW_MS
          ? previousStreak.count + 1
          : 1
        if (nextCount < BOT_ERROR_TRANSIENT_MIN_CONSECUTIVE) {
          await context.ctx.storage.put<BotErrorAlertState>(stateKey, {
            ...(stored.lastAlertAt !== undefined ? { lastAlertAt: stored.lastAlertAt } : {}),
            transientStreak: { count: nextCount, lastAt: now },
            ...(Object.keys(signatures).length > 0 ? { alertedSignatures: signatures } : {}),
          })
          getBotAlertPresenceMap(context.ctx).set(input.botId, "present")
          return false
        }
      }

      const lastSameSignatureAt = signatures[classification.signature]
      if (lastSameSignatureAt !== undefined && now - lastSameSignatureAt < BOT_ERROR_REPEAT_COOLDOWN_MS) {
        return false
      }

      if (stored.lastAlertAt !== undefined && now - stored.lastAlertAt < BOT_ERROR_CASCADE_WINDOW_MS) {
        return false
      }

      const codeAllowed = await checkBotErrorRateLimit(
        context.env,
        "bot-error-alert-code",
        `${input.botId}:${embed.code}`,
        BOT_ERROR_CODE_WINDOW_MS,
        BOT_ERROR_CODE_MAX,
      )
      if (!codeAllowed) return false

      const stormAllowed = await checkBotErrorRateLimit(
        context.env,
        "bot-error-alert-storm",
        input.botId,
        BOT_ERROR_STORM_WINDOW_MS,
        BOT_ERROR_STORM_MAX,
      )
      if (!stormAllowed) return false

      return true
    })

    if (!admitted) return false

    const fallbackContent = formatBotErrorFallbackContent(embed)
    return (await deliverBotOwnerDmEmbedMessage(context, db, {
      ownerUserId: input.ownerUserId,
      botId: input.botId,
      botName: input.botName,
      botDiscriminator: input.botDiscriminator,
      fallbackContent,
      embed,
      routePrefix: "ws-do:bot-error-dm",
      notifyUser: input.notifyUser,
      afterCreate: async () => {
        await withBotAlertLock(context.ctx, input.botId, async () => {
          const now = Date.now()
          const stateKey = botErrorStateKey(input.botId)
          const stored = (await context.ctx.storage.get<BotErrorAlertState>(stateKey)) ?? {}
          const signatures = pruneSignatures(stored.alertedSignatures, now)
          signatures[classification.signature] = now
          await context.ctx.storage.put<BotErrorAlertState>(stateKey, {
            lastAlertAt: now,
            alertedSignatures: pruneSignatures(signatures, now),
          })
          getBotAlertPresenceMap(context.ctx).set(input.botId, "present")
        })
      },
    })) === "delivered"
  } catch (err) {
    context.log.warn("bot_error_dm_alert_failed", {
      botId: input.botId,
      ownerUserId: input.ownerUserId,
      code: input.code,
      err: err instanceof Error ? err : new Error(String(err)),
    })
    return false
  }
}

interface DeliverBotOwnerDmEmbedInput {
  ownerUserId: string
  botId: string
  botName: string
  botDiscriminator: string
  fallbackContent: string
  embed: unknown
  clientNonce?: string
  silentSystem?: boolean
  routePrefix: string
  notifyUser?: (userId: string, payload: unknown) => Promise<void>
  afterCreate?: () => Promise<void>
}

export type BotOwnerDmDeliveryOutcome = "delivered" | "duplicate" | "skipped" | "failed"

async function deliverBotOwnerDmEmbedMessage(
  context: WsDurableContext,
  db: Database,
  input: DeliverBotOwnerDmEmbedInput,
): Promise<BotOwnerDmDeliveryOutcome> {
  const dm = await withD1Retry(
    () => queries.communityDm.createOrGetDM(db, {
      userId1: input.ownerUserId,
      userId2: input.botId,
    }),
    { route: `${input.routePrefix}-channel` },
  )
  let created: Awaited<ReturnType<typeof queries.communityMessage.createMessage>>
  try {
    created = await withD1Retry(
      () => queries.communityMessage.createMessage(db, {
        authorId: input.botId,
        authorKind: "bot",
        channelId: dm.id,
        content: input.fallbackContent,
        embeds: JSON.stringify([input.embed]),
        ...(input.silentSystem ? { type: "system" } : {}),
        ...(input.clientNonce ? { clientNonce: input.clientNonce } : {}),
        skipAuthorWatermark: true,
      }),
      { route: `${input.routePrefix}-message` },
    )
  } catch (err) {
    if (input.clientNonce) {
      const existing = await withD1Retry(
        () => queries.communityMessage.getMessageByAuthorAndNonce(db, input.botId, input.clientNonce!),
        { route: `${input.routePrefix}-nonce` },
      ).catch(() => null)
      if (existing) return "duplicate"
    }
    throw err
  }
  if (!created) return "failed"
  if (input.afterCreate) {
    await input.afterCreate()
  }

  const fetchedProfiles = await withD1Retry(
    () =>
      queries.communityUserProfile.getResourceProfiles(db, [input.botId], {
        kind: "owner_self",
        ownerUserId: input.ownerUserId,
      }),
    { route: `${input.routePrefix}-profile` },
  ).catch(() => [])
  const existingProfile = fetchedProfiles.find((profile) => profile.id === input.botId)
  const botProfile = existingProfile ?? {
    id: input.botId,
    name: input.botName,
    discriminator: input.botDiscriminator,
    avatar: null,
    avatarVersion: 0,
  }
  const profiles = existingProfile ? fetchedProfiles : [botProfile]

  const notify = input.notifyUser ?? ((userId, payload) => notifyUserDO(context, userId, payload))
  await notify(input.ownerUserId, {
    type: WS_EVENTS.MESSAGE_CREATE,
    channelId: dm.id,
    message: {
      id: created.id,
      channelId: dm.id,
      seq: created.seq,
      authorId: input.botId,
      authorName: botProfile.name,
      authorAvatar: botProfile.avatar ?? null,
      authorAvatarVersion: botProfile.avatarVersion,
      createdAt: created.createdAt,
      type: input.silentSystem ? "system" : "chat",
      content: created.content,
      replyToId: null,
      clientNonce: input.clientNonce ?? null,
      attachments: [],
      embeds: [input.embed],
    },
    profiles,
  }).catch(() => { })

  if (!input.silentSystem) {
    await notify(input.ownerUserId, {
      type: WS_EVENTS.UNREAD_BUMP,
      userId: input.ownerUserId,
      channelId: dm.id,
      isMention: false,
    }).catch(() => { })
  }

  return "delivered"
}

interface DeliverBotMemoryUpdateDmInput {
  ownerUserId: string
  botId: string
  botName: string
  botDiscriminator: string
  eventId: string | null
  payload: BotMemoryUpdatePayload
  occurredAt: string | null
  notifyUser?: (userId: string, payload: unknown) => Promise<void>
}

export async function deliverBotMemoryUpdateDmMessage(
  context: WsDurableContext,
  db: Database,
  input: DeliverBotMemoryUpdateDmInput,
): Promise<BotOwnerDmDeliveryOutcome> {
  try {
    if (!input.ownerUserId || !input.botId || input.ownerUserId === input.botId || !input.payload.memoryChanged) {
      return "skipped"
    }
    const parsedTime = input.occurredAt ? Date.parse(input.occurredAt) : NaN
    const occurredAt = Number.isFinite(parsedTime) ? new Date(parsedTime).toISOString() : new Date().toISOString()
    const trimmedEventId = input.eventId?.trim() || null
    const embed = buildBotMemoryUpdateEmbed({
      botId: input.botId,
      eventId: trimmedEventId,
      occurredAt,
      ...input.payload,
    })
    const notifyBotMemoryUpdates = await withD1Retry(
      () => queries.communityUserProfile.getNotifyBotMemoryUpdates(db, input.ownerUserId),
      { route: "ws-do:bot-memory-dm-pref" },
    ).catch(() => true)
    return await deliverBotOwnerDmEmbedMessage(context, db, {
      ownerUserId: input.ownerUserId,
      botId: input.botId,
      botName: input.botName,
      botDiscriminator: input.botDiscriminator,
      fallbackContent: formatBotMemoryUpdateFallbackContent(embed),
      embed,
      ...(trimmedEventId ? { clientNonce: `srv:bot-memory:${trimmedEventId}` } : {}),
      silentSystem: !notifyBotMemoryUpdates,
      routePrefix: "ws-do:bot-memory-dm",
      notifyUser: input.notifyUser,
    })
  } catch (err) {
    context.log.warn("bot_memory_dm_message_failed", {
      botId: input.botId,
      ownerUserId: input.ownerUserId,
      err: err instanceof Error ? err : new Error(String(err)),
    })
    return "failed"
  }
}
