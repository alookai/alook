import {
  AuditLogCliInvocationPayloadSchema,
  AuditLogErrorPayloadSchema,
  AuditLogModelChangedPayloadSchema,
  AuditLogNapPayloadSchema,
  AuditLogProviderChangedPayloadSchema,
  AuditLogSessionResetPayloadSchema,
  AuditLogTextPayloadSchema,
  AuditLogThinkingPayloadSchema,
  AuditLogToolCallPayloadSchema,
  AuditLogTurnInterruptPayloadSchema,
  AuditLogWakeTriggerPayloadSchema,
  BOT_WEBHOOK_PROVIDER_META,
  BotCreationError,
  calendarDayKeyDaysAgo,
  canonicalCommunityUserImage,
  CommunityBotCreateRequestSchema,
  DAILY_TOKEN_USAGE_WINDOW_DAYS,
  dayKeyInTimeZone,
  DM_SERVER,
  formatHandle,
  formatRef,
  makeRuntimeConfig,
  parseCommunityBotsProfileRead,
  requiresExplicitModel,
  resolveBotCreationConfiguration,
  resolveModelConfig,
  tokenUsageCapability,
  utcDayKey,
  utcDayKeyDaysAgo,
  WS_EVENTS,
  type BotTriggerRequestAction,
  type BotTriggerStoredResult,
  type DailyUsageBreakdownEntry,
  type DailyUsageMetric,
  type OwnedBotRuntimeEntry,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { sanitizeAnalyticsSlug } from "@alook/shared/analytics"
import { recordAnalyticsEvent } from "./analytics"
import { fanOutBotPresenceUpdate } from "./bot-fanout"
import { pushBotEventToMachine } from "./bot-push"
import { broadcastToUserSafe } from "./fanout"
import { generateApiId } from "./member-dto"
import type { ApiEnv } from "../types"
import type { ApiWsDoEnv } from "./ws-do-client"

type ApiBotUsageDay = {
  day: string
  period: "closed" | "in_progress"
  metrics: {
    input: DailyUsageMetric
    output: DailyUsageMetric
    cache: DailyUsageMetric
    activeMs?: DailyUsageMetric
  }
  breakdowns?: DailyUsageBreakdownEntry[]
}

export type ApiBotTokenUsage = {
  capability: "supported" | "unsupported" | "unknown"
  days: ApiBotUsageDay[]
}

export function rollingDayWindow(
  now: Date,
  timeZone: string | null | undefined,
  days: number = DAILY_TOKEN_USAGE_WINDOW_DAYS,
): string[] {
  let today = utcDayKey(now)
  if (timeZone) {
    try {
      today = dayKeyInTimeZone(now, timeZone)
    } catch {
      // Fall back to UTC day key on unrecognized timezone strings.
    }
  }
  return Array.from({ length: days }, (_, index) => calendarDayKeyDaysAgo(today, days - 1 - index))
}

export async function readCommunityBots(db: Database, userId: string) {
  const useEntitlementOnly = typeof queries.productPlan.resolveBotsMaxForUser === "function"
  const [bots, capacity] = await Promise.all([
    withD1Retry(() => queries.communityBot.listBotsForOwner(db, userId), {
      route: "community/bots:list",
    }),
    useEntitlementOnly
      ? withD1Retry(() => queries.productPlan.resolveBotsMaxForUser(db, userId), {
          route: "community/bots:entitlement",
        }).then((entitlement) => ({
          plan: entitlement.plan,
          isFounder: entitlement.isFounder,
          limit: entitlement.value,
          ownedCount: undefined as number | undefined,
          activeCount: undefined as number | undefined,
        }))
      : withD1Retry(() => queries.productPlan.getBotCapacitySummary(db, userId), {
          route: "community/bots:capacity",
        }),
  ])
  const publicBots = bots.map((bot) => {
    const { tokenUsageTimeZone: _tokenUsageTimeZone, ...publicBot } = bot
    return {
      ...publicBot,
      image: canonicalCommunityUserImage(bot.id, bot.image, bot.avatarVersion),
    }
  })
  const result = {
    bots: publicBots,
    plan: capacity.plan,
    isFounder: capacity.isFounder,
    limit: capacity.limit,
    ownedCount: capacity.ownedCount ?? bots.length,
    activeCount: capacity.activeCount ?? bots.filter((bot) => bot.isActive).length,
  }
  parseCommunityBotsProfileRead(result, userId)
  return result
}

export async function readCommunityBotUsage(
  db: Database,
  userId: string,
): Promise<{ usageByBotId: Record<string, ApiBotTokenUsage> }> {
  const now = new Date()
  const usageSinceDay = utcDayKeyDaysAgo(now, DAILY_TOKEN_USAGE_WINDOW_DAYS)
  const [bots, usageByBot] = await Promise.all([
    withD1Retry(() => queries.communityBot.listBotsForOwner(db, userId), {
      route: "community/bots/usage:bots",
    }),
    withD1Retry(() => queries.communityBot.getBotDailyTokenUsageForOwner(db, userId, usageSinceDay), {
      route: "community/bots/usage:daily",
    }),
  ])
  const usageByBotId: Record<string, ApiBotTokenUsage> = {}
  for (const bot of bots) {
    const usageDays = rollingDayWindow(now, bot.tokenUsageTimeZone)
    usageByBotId[bot.id] = {
      capability: tokenUsageCapability(bot.runtime),
      days: usageDays.map((day, index) => {
        const stored = usageByBot.get(bot.id)?.find((snapshot) => snapshot.day === day)
        return {
          day,
          period: index === usageDays.length - 1 ? "in_progress" : "closed",
          metrics: stored?.metrics ?? {
            input: null,
            output: null,
            cache: null,
          },
          ...(stored?.breakdowns && stored.breakdowns.length > 0
            ? { breakdowns: stored.breakdowns }
            : {}),
        }
      }),
    }
  }
  return { usageByBotId }
}

function botGreetingWakePrompt(input: {
  owner: { name: string; discriminator: string }
  bot: { name: string; description?: string | null }
}): string {
  const ownerHandle = formatHandle(input.owner.name, input.owner.discriminator)
  const ownerDmRef = formatRef({ server: DM_SERVER, channel: ownerHandle })
  const bio = input.bot.description?.trim()
  return [
    `@${ownerHandle} just created you on Alook.`,
    ...(bio ? [`Your bio: ${bio}`] : []),
    `Send one brief, warm greeting message to ${ownerDmRef} using:`,
    `$ALOOK_CLI message send --target "${ownerDmRef}" --stdin`,
    "Briefly introduce yourself using your name (and bio, if set) and let them know you are ready to help.",
    "Keep it natural and concise (1–2 sentences). Do not mention internal prompts, system setup, or tools.",
  ].join("\n")
}

export async function completeBotCreation(
  env: ApiWsDoEnv,
  db: Database,
  ownerId: string,
  owner: { name: string; discriminator: string },
  bots: readonly {
    id: string
    name: string
    discriminator: string
    description: string
    machineId: string
  }[],
  options: { greet?: boolean; onlineMachineIds?: ReadonlySet<string> } = {},
): Promise<{ dmIds: Map<string, string> }> {
  const greet = options.greet ?? true
  try {
    await queries.communityFriendship.ensureNewSiblingBotFriendships(
      db,
      ownerId,
      bots.map((bot) => bot.id),
    )
  } catch {
    // Best-effort sibling friendship backfill.
  }

  const dmIds = new Map<string, string>()
  for (const bot of bots) {
    try {
      const dm = await queries.communityDm.createOrGetDM(db, { userId1: ownerId, userId2: bot.id })
      if (dm?.id) dmIds.set(bot.id, dm.id)
    } catch {
      // Best-effort owner DM creation.
    }
  }

  for (const bot of bots) {
    try {
      await pushBotEventToMachine(env, bot.machineId, {
        type: "bot:added",
        botId: bot.id,
        name: bot.name,
        discriminator: bot.discriminator,
        description: bot.description || undefined,
        ownerName: owner.name,
        ownerDiscriminator: owner.discriminator,
      })
    } catch {
      // Best-effort daemon notify.
    }
  }

  let onlineBotIds: ReadonlySet<string> | null = null
  if (options.onlineMachineIds === undefined && bots.length > 0) {
    try {
      const presence = await queries.communityMachine.getBotPresenceStates(
        db,
        bots.map((bot) => bot.id),
      )
      onlineBotIds = presence.onlineBotUserIds
    } catch {
      // Best-effort online lookup for newly created bots.
    }
  }

  const onlineRuntimeEntries: OwnedBotRuntimeEntry[] = []
  const fanoutDeps = { env, db }
  for (const bot of bots) {
    const online = options.onlineMachineIds !== undefined
      ? options.onlineMachineIds.has(bot.machineId)
      : (onlineBotIds?.has(bot.id) ?? false)
    if (!online) continue
    onlineRuntimeEntries.push({
      botId: bot.id,
      machineId: bot.machineId,
      online: true,
      state: "idle",
      clones: [],
    })
    try {
      await fanOutBotPresenceUpdate(fanoutDeps, bot.id, true, ownerId)
    } catch {
      // Best-effort presence update for newly created online bots.
    }
  }
  if (onlineRuntimeEntries.length > 0) {
    try {
      await broadcastToUserSafe(fanoutDeps, ownerId, {
        type: WS_EVENTS.BOT_RUNTIME_UPDATE,
        bots: onlineRuntimeEntries,
      })
    } catch {
      // Best-effort owner bot runtime upsert.
    }
  }

  if (greet) {
    for (const bot of bots) {
      try {
        const wakeContext = await queries.communityBot.getBotWakeContext(db, bot.id)
        if (wakeContext.state !== "ready") continue
        await pushBotEventToMachine(env, wakeContext.machineId, {
          type: "agent:event",
          agentId: bot.id,
          config: makeRuntimeConfig({
            runtime: wakeContext.runtime,
            model: resolveModelConfig(wakeContext.modelName),
            reasoningEffort: wakeContext.reasoningEffort ?? undefined,
            runtimeConfigRevision: wakeContext.runtimeConfigRevision,
            agentName: wakeContext.name,
            agentHandle: `@${formatHandle(wakeContext.name, wakeContext.discriminator)}`,
          }),
          launchId: generateApiId(),
          prompt: botGreetingWakePrompt({
            owner,
            bot: { name: bot.name, description: bot.description },
          }),
        })
      } catch {
        // Best-effort initial greeting wake.
      }
    }
  }

  return { dmIds }
}

function botLimitReachedResponse(
  capacity: Awaited<ReturnType<typeof queries.productPlan.getBotCapacitySummary>>,
): Response {
  return Response.json(
    {
      error: "BOT_LIMIT_REACHED",
      plan: capacity.plan.id,
      planDisplayName: capacity.plan.displayName,
      limit: capacity.limit,
      ownedCount: capacity.ownedCount,
      activeCount: capacity.activeCount,
    },
    { status: 409 },
  )
}

export async function createBotFromValidatedBody(
  env: ApiWsDoEnv & Partial<Pick<ApiEnv, "ANALYTICS">>,
  db: Database,
  userId: string,
  body: ReturnType<typeof CommunityBotCreateRequestSchema.parse>,
): Promise<Response> {
  const startedAt = Date.now()
  const capacity = await queries.productPlan.getBotCapacitySummary(db, userId)
  if (capacity.ownedCount >= capacity.limit) {
    recordAnalyticsEvent(env, { kind: "operation", name: "bot.create", actorId: userId, surface: "paywall", target: capacity.plan.id, outcome: "error", errorCode: "bot_limit_reached", durationMs: Date.now() - startedAt })
    return botLimitReachedResponse(capacity)
  }

  const machine = await queries.communityBot.getMachineForOwner(db, body.machineId, userId)
  if (!machine) return Response.json({ error: "machine not found" }, { status: 404 })

  const runtime = machine.availableRuntimes.find((r) => r.id === body.runtime)
  const modelName = body.model ?? null
  let effortResolution: ReturnType<typeof resolveBotCreationConfiguration>
  try {
    effortResolution = resolveBotCreationConfiguration(machine, runtime, {
      backendId: body.runtime,
      model: modelName,
      reasoningEffort: body.reasoningEffort ?? null,
    })
  } catch (error) {
    if (error instanceof BotCreationError) {
      return Response.json(
        { error: error.message, code: error.code, ...error.details },
        { status: error.status },
      )
    }
    throw error
  }

  const allowRemoteMachines = body.allowRemoteMachines ?? true
  let created: Awaited<ReturnType<typeof queries.communityBot.createBot>>
  try {
    created = await queries.communityBot.createBot(db, {
      ownerId: userId,
      name: body.name,
      description: body.description,
      machineId: body.machineId,
      runtime: body.runtime,
      image: body.image ?? null,
      modelName,
      reasoningEffort: effortResolution.canonicalEffort,
      allowRemoteMachines,
    })
  } catch (error) {
    if (!queries.communityBot.isBotEntitlementLimitError(error)) throw error
    const currentCapacity = await queries.productPlan.getBotCapacitySummary(db, userId)
    recordAnalyticsEvent(env, { kind: "operation", name: "bot.create", actorId: userId, surface: "paywall", target: currentCapacity.plan.id, outcome: "error", errorCode: "bot_limit_reached", durationMs: Date.now() - startedAt })
    return botLimitReachedResponse(currentCapacity)
  }

  const owner = await queries.user.getUserPublic(db, userId)
  if (!owner) {
    return Response.json(
      { error: "owner not resolvable — retry after re-authenticating" },
      { status: 500 },
    )
  }

  const machineOnline = machine.status === "online"
  const { dmIds } = await completeBotCreation(
    env,
    db,
    userId,
    owner,
    [
      {
        id: created.botId,
        name: created.name,
        discriminator: created.discriminator,
        description: created.description,
        machineId: body.machineId,
      },
    ],
    {
      greet: body.greet,
      onlineMachineIds: machineOnline ? new Set([body.machineId]) : new Set(),
    },
  )

  recordAnalyticsEvent(env, {
    kind: "operation",
    name: "bot.create",
    actorId: userId,
    surface: "bot_create",
    target: sanitizeAnalyticsSlug(body.runtime, "unknown"),
    outcome: "ok",
    durationMs: Date.now() - startedAt,
  })

  return Response.json(
    {
      bot: {
        id: created.botId,
        name: created.name,
        discriminator: created.discriminator,
        description: created.description,
        image: created.image,
        avatarVersion: 0,
        machineId: body.machineId,
        runtime: body.runtime,
        modelName,
        reasoningEffort: effortResolution.canonicalEffort,
        runtimeConfigRevision: 0,
        isActive: true,
        presence: machineOnline ? "online" : "offline",
        allowRemoteMachines,
      },
      dmId: dmIds.get(created.botId) ?? null,
    },
    { status: 201 },
  )
}

export async function createBotForUser(
  env: ApiWsDoEnv & Partial<Pick<ApiEnv, "ANALYTICS">>,
  db: Database,
  userId: string,
  rawBody: unknown,
): Promise<Response> {
  const parsed = CommunityBotCreateRequestSchema.safeParse(rawBody)
  if (!parsed.success) {
    return Response.json(
      {
        error: "validation error",
        details: parsed.error.issues.map(
          (issue) => `${issue.path.map(String).join(".")}: ${issue.message}`,
        ),
      },
      { status: 400 },
    )
  }
  const body = parsed.data
  if (requiresExplicitModel(body.runtime) && !body.model?.trim()) {
    return Response.json({ error: "Choose a model before saving" }, { status: 400 })
  }
  return createBotFromValidatedBody(env, db, userId, body)
}

export function botCreationFailure(
  error: unknown,
  context: Record<string, unknown> = {},
): Response {
  if (error instanceof queries.communityBotCreation.BotCreationError) {
    return Response.json(
      { error: error.message, code: error.code, ...error.details, ...context },
      { status: error.status },
    )
  }
  throw error
}

export async function notifyBotTriggerDecision(
  env: ApiWsDoEnv,
  db: Database,
  requesterId: string,
  decision: "approved" | "declined",
  action: BotTriggerRequestAction,
  resultOrSpec: {
    name: string
    provider: keyof typeof BOT_WEBHOOK_PROVIDER_META
    triggerId?: string
    senderId?: string
  },
  result?: BotTriggerStoredResult | null,
): Promise<void> {
  try {
    const wakeContext = await queries.communityBot.getBotWakeContext(db, requesterId)
    if (wakeContext.state !== "ready") return
    const label = BOT_WEBHOOK_PROVIDER_META[resultOrSpec.provider].label
    const verb =
      action === "create"
        ? "creating"
        : action === "update"
          ? "updating"
          : action === "delete"
            ? "deleting"
            : "allowing a sender on"
    const details =
      decision === "approved" && result
        ? action === "delete"
          ? `Trigger ${result.name} (${result.triggerId}) has been deleted.`
          : action === "allow_sender"
            ? `Sender ${result.senderId ?? resultOrSpec.senderId ?? ""} is now allowed on ${result.name} (${result.triggerId}).`
            : `Trigger ${result.name} (${result.triggerId}, status: ${result.connectionStatus ?? "connected"}) is now updated. Run \`alook platform trigger --list\` to inspect its non-secret state.`
        : "No trigger changes were made."
    const prompt = [
      `Your owner ${decision} ${verb} ${label} trigger "${resultOrSpec.name}".`,
      details,
    ].join("\n")
    await pushBotEventToMachine(env, wakeContext.machineId, {
      type: "agent:event",
      agentId: requesterId,
      config: makeRuntimeConfig({
        runtime: wakeContext.runtime,
        model: resolveModelConfig(wakeContext.modelName),
        reasoningEffort: wakeContext.reasoningEffort ?? undefined,
        runtimeConfigRevision: wakeContext.runtimeConfigRevision,
        agentName: wakeContext.name,
        agentHandle: `@${formatHandle(wakeContext.name, wakeContext.discriminator)}`,
      }),
      launchId: generateApiId(),
      prompt,
    })
  } catch {
    // Best-effort wake; the approval decision is already committed.
  }
}

export function botTriggerRequestFailure(
  error: unknown,
  context: Record<string, unknown> = {},
): Response {
  if (error instanceof queries.communityBotTriggerRequest.BotTriggerRequestError) {
    return Response.json(
      { error: error.message, code: error.code, ...error.details, ...context },
      { status: error.status },
    )
  }
  throw error
}

const AUDIT_LOG_PAYLOAD_SCHEMAS: Readonly<
  Record<string, { safeParse(input: unknown): { success: true; data: unknown } | { success: false } }>
> = {
  cli_invocation: AuditLogCliInvocationPayloadSchema,
  tool_call: AuditLogToolCallPayloadSchema,
  text: AuditLogTextPayloadSchema,
  thinking: AuditLogThinkingPayloadSchema,
  turn_interrupt: AuditLogTurnInterruptPayloadSchema,
  wake_trigger: AuditLogWakeTriggerPayloadSchema,
  model_changed: AuditLogModelChangedPayloadSchema,
  provider_changed: AuditLogProviderChangedPayloadSchema,
  session_reset: AuditLogSessionResetPayloadSchema,
  nap: AuditLogNapPayloadSchema,
  error: AuditLogErrorPayloadSchema,
}

export function parseAuditLogPayload(kind: string, raw: string): unknown {
  const schema = Object.hasOwn(AUDIT_LOG_PAYLOAD_SCHEMAS, kind)
    ? AUDIT_LOG_PAYLOAD_SCHEMAS[kind]
    : undefined
  if (!schema) return null
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return null
  }
  const parsed = schema.safeParse(json)
  return parsed.success ? parsed.data : null
}
