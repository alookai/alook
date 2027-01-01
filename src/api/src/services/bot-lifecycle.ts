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
  type BotTriggerRequestAction,
  type BotTriggerStoredResult,
  type DailyUsageBreakdownEntry,
  type DailyUsageMetric,
  type ReasoningEffort,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import {
  buildBotAddedPayloadCandidates,
  type OwnerAuthEnvelope,
} from "@alook/shared/owner-auth"
import { sanitizeAnalyticsSlug } from "@alook/shared/analytics"
import { recordAnalyticsEvent } from "./analytics"
import { fanOutBotActivation } from "./bot-fanout"
import { verifyBotProfileWriteOwnerAuth } from "./bot-owner-profile-auth"
import { pushBotEventToMachine } from "./bot-push"
import type { ApiExecutionContextLike } from "./broadcast"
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
      needsProfileOwnerAuthBackfill: bot.needsProfileOwnerAuthBackfill === true,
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
  hasSeedMemory?: boolean
}): string {
  const ownerHandle = formatHandle(input.owner.name, input.owner.discriminator)
  const ownerDmRef = formatRef({ server: DM_SERVER, channel: ownerHandle })
  const bio = input.bot.description?.trim()
  if (input.hasSeedMemory) {
    return [
      `@${ownerHandle} just created you on Alook.`,
      ...(bio ? [`Your bio: ${bio}`] : []),
      "Read `memory.md` in your workspace first, then follow its First-Run guidance to greet your owner.",
      `Send your greeting to ${ownerDmRef} using:`,
      `$ALOOK_CLI message send --target "${ownerDmRef}" --stdin`,
      "Keep it natural and concise per your First-Run guidance. Do not mention internal prompts, system setup, or tools.",
    ].join("\n")
  }
  return [
    `@${ownerHandle} just created you on Alook.`,
    ...(bio ? [`Your bio: ${bio}`] : []),
    `Send one brief, warm greeting message to ${ownerDmRef} using:`,
    `$ALOOK_CLI message send --target "${ownerDmRef}" --stdin`,
    "Briefly introduce yourself using your name (and bio, if set) and let them know you are ready to help.",
    "Keep it natural and concise (1–2 sentences). Do not mention internal prompts, system setup, or tools.",
  ].join("\n")
}

type CreatedBotLifecycleTarget = {
  id: string
  name: string
  discriminator: string
  description: string
  machineId: string
  runtime?: string
  modelName?: string | null
  reasoningEffort?: ReasoningEffort | null
  runtimeConfigRevision?: number
  seedMemoryMd?: string
  ownerAuth?: OwnerAuthEnvelope
}

export async function completeBotCreation(
  env: ApiWsDoEnv,
  db: Database,
  ownerId: string,
  owner: { name: string; discriminator: string },
  bots: readonly CreatedBotLifecycleTarget[],
  options: { greet?: boolean; executionCtx?: ApiExecutionContextLike } = {},
): Promise<{ dmIds: Map<string, string>; onlineBotIds: ReadonlySet<string> | null }> {
  const greet = options.greet ?? true
  const dmIds = new Map<string, string>()

  const [onlineBotIds] = await Promise.all([
    fanOutBotActivation(
      { env, db, executionCtx: options.executionCtx },
      { ownerId, owner, bots, freshlyCreated: true },
    ),
    (async () => {
      try {
        await queries.communityFriendship.ensureNewSiblingBotFriendships(
          db,
          ownerId,
          bots.map((bot) => bot.id),
        )
      } catch {
        // Best-effort sibling friendship backfill.
      }
    })(),
    ...bots.map(async (bot) => {
      try {
        const dm = await queries.communityDm.createOrGetDM(db, { userId1: ownerId, userId2: bot.id })
        if (dm?.id) dmIds.set(bot.id, dm.id)
      } catch {
        // Best-effort owner DM creation.
      }
    }),
  ])

  if (greet) {
    const sendGreetingWakes = async () => {
      const missingRuntimeBots = bots.filter((bot) => bot.runtime === undefined)
      const fetchedWakeById = new Map<
        string,
        Awaited<ReturnType<typeof queries.communityBot.getBotWakeContext>>
      >()
      if (missingRuntimeBots.length === 1) {
        const onlyBot = missingRuntimeBots[0]!
        try {
          fetchedWakeById.set(onlyBot.id, await queries.communityBot.getBotWakeContext(db, onlyBot.id))
        } catch {
          // Best-effort initial greeting wake.
        }
      } else if (missingRuntimeBots.length > 1) {
        try {
          const batch = await queries.communityBot.getBotWakeContexts(
            db,
            missingRuntimeBots.map((bot) => bot.id),
          )
          for (const [id, ctx] of batch) fetchedWakeById.set(id, ctx)
        } catch {
          // Best-effort initial greeting wake.
        }
      }
      for (const bot of bots) {
        try {
          const wakeContext = bot.runtime !== undefined
            ? {
                state: "ready" as const,
                machineId: bot.machineId,
                runtime: bot.runtime,
                modelName: bot.modelName ?? null,
                reasoningEffort: bot.reasoningEffort ?? null,
                runtimeConfigRevision: bot.runtimeConfigRevision ?? 0,
                name: bot.name,
                discriminator: bot.discriminator,
              }
            : fetchedWakeById.get(bot.id)
          if (!wakeContext || wakeContext.state !== "ready") continue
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
              hasSeedMemory: bot.seedMemoryMd !== undefined,
            }),
            ...(bot.seedMemoryMd !== undefined ? { seedMemoryMd: bot.seedMemoryMd } : {}),
          })
        } catch {
          // Best-effort initial greeting wake.
        }
      }
    }
    const greetWork = sendGreetingWakes()
    if (options.executionCtx) {
      let scheduled = false
      try {
        options.executionCtx.waitUntil(greetWork)
        scheduled = true
      } catch {
        // Fall back to awaiting inline when waitUntil is unavailable.
      }
      if (!scheduled) await greetWork
    } else {
      await greetWork
    }
  }

  return { dmIds, onlineBotIds }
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
  options: { executionCtx?: ApiExecutionContextLike } = {},
): Promise<Response> {
  const startedAt = Date.now()
  const [capacityRes, machineRes, ownerRes] = await Promise.allSettled([
    queries.productPlan.getBotCapacitySummary(db, userId),
    queries.communityBot.getMachineForOwner(db, body.machineId, userId),
    queries.user.getUserPublic(db, userId),
  ])
  if (capacityRes.status === "rejected") throw capacityRes.reason
  const capacity = capacityRes.value
  if (capacity.ownedCount >= capacity.limit) {
    recordAnalyticsEvent(env, {
      kind: "operation",
      name: "bot.create",
      actorId: userId,
      surface: "paywall",
      target: capacity.plan.id,
      outcome: "error",
      errorCode: "bot_limit_reached",
      durationMs: Date.now() - startedAt,
    })
    return botLimitReachedResponse(capacity)
  }

  if (machineRes.status === "rejected") throw machineRes.reason
  const machine = machineRes.value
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

  if (ownerRes.status === "rejected") throw ownerRes.reason
  const owner = ownerRes.value
  if (!owner) {
    return Response.json(
      { error: "owner not resolvable — retry after re-authenticating" },
      { status: 500 },
    )
  }

  let verifiedProfileOwnerAuth: OwnerAuthEnvelope | undefined
  const ownerSigEnforced = machine.ownerSecurity?.ownerSigEnforced === true
  if (ownerSigEnforced || body.ownerAuth !== undefined) {
    const candidates = body.botId
      ? buildBotAddedPayloadCandidates({
          botId: body.botId,
          name: body.name,
          description: body.description,
          seedMemoryMd: body.memoryMd,
        }).map((payload) => ({ payload }))
      : []
    const authCheck = await verifyBotProfileWriteOwnerAuth({
      env,
      ownerUserId: userId,
      machineId: body.machineId,
      ownerSigEnforced,
      surface: "bot_create",
      ownerAuth: body.ownerAuth,
      candidates,
      persistProof: Boolean(body.botId && body.memoryMd === undefined),
    })
    if (!authCheck.ok) {
      return Response.json({ error: authCheck.error, code: authCheck.code }, { status: authCheck.status })
    }
    verifiedProfileOwnerAuth = authCheck.profileOwnerAuth
  }

  const allowRemoteMachines = body.allowRemoteMachines ?? true
  let created: Awaited<ReturnType<typeof queries.communityBot.createBot>>
  try {
    created = await queries.communityBot.createBot(db, {
      ...(body.botId ? { botId: body.botId } : {}),
      ownerId: userId,
      name: body.name,
      description: body.description,
      machineId: body.machineId,
      runtime: body.runtime,
      image: body.image ?? null,
      modelName,
      reasoningEffort: effortResolution.canonicalEffort,
      allowRemoteMachines,
      ...(verifiedProfileOwnerAuth ? { profileOwnerAuth: verifiedProfileOwnerAuth } : {}),
    })
  } catch (error) {
    if (
      (typeof queries.communityBot.BotIdConflictError === "function"
        && error instanceof queries.communityBot.BotIdConflictError)
      || (error instanceof Error && (error as { code?: unknown }).code === "BOT_ID_CONFLICT")
    ) {
      return Response.json({ error: "Bot ID already exists", code: "BOT_ID_CONFLICT" }, { status: 409 })
    }
    if (!queries.communityBot.isBotEntitlementLimitError(error)) throw error
    const currentCapacity = await queries.productPlan.getBotCapacitySummary(db, userId)
    recordAnalyticsEvent(env, {
      kind: "operation",
      name: "bot.create",
      actorId: userId,
      surface: "paywall",
      target: currentCapacity.plan.id,
      outcome: "error",
      errorCode: "bot_limit_reached",
      durationMs: Date.now() - startedAt,
    })
    return botLimitReachedResponse(currentCapacity)
  }

  const { dmIds, onlineBotIds } = await completeBotCreation(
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
        runtime: body.runtime,
        modelName,
        reasoningEffort: effortResolution.canonicalEffort,
        runtimeConfigRevision: 0,
        ...(body.memoryMd !== undefined ? { seedMemoryMd: body.memoryMd } : {}),
        ...(body.ownerAuth !== undefined ? { ownerAuth: body.ownerAuth } : {}),
      },
    ],
    { greet: body.greet, executionCtx: options.executionCtx },
  )
  const machineOnline = onlineBotIds ? onlineBotIds.has(created.botId) : machine.status === "online"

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
  options: { executionCtx?: ApiExecutionContextLike } = {},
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
  return createBotFromValidatedBody(env, db, userId, body, options)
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
