import { BotCreationError, CommunityBotCreateRequestSchema, DM_SERVER, formatHandle, formatRef, makeRuntimeConfig, requiresExplicitModel, resolveBotCreationConfiguration, resolveModelConfig } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { pushBotEventToMachine } from "./bot-push"
import { getPrimaryDb } from "./db"
import { generateApiId } from "./member-dto"
import type { ApiWsDoEnv } from "./ws-do-client"

export interface ApiCompleteBotCreationOptions {
  greet?: boolean
}

export interface ApiCompleteBotCreationResult {
  dmIds: Map<string, string>
}

export interface ApiResourceCreationContext {
  env: ApiWsDoEnv & { DB: D1Database }
  userId: string
  beforeCreate?: () => Promise<Response | null>
}

export function botGreetingWakePrompt(input: {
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
  options: ApiCompleteBotCreationOptions = {},
): Promise<ApiCompleteBotCreationResult> {
  const greet = options.greet ?? true
  try {
    await queries.communityFriendship.ensureNewSiblingBotFriendships(
      db,
      ownerId,
      bots.map((bot) => bot.id),
    )
  } catch {
    // Best-effort sibling friendship setup.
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
      // Best-effort live daemon notification.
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
        // Best-effort greeting wake.
      }
    }
  }

  return { dmIds }
}

export async function parseJsonWithSchema<T>(
  req: Request,
  schema: { parse(data: unknown): T },
): Promise<[T, null] | [null, Response]> {
  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    return [null, Response.json({ error: "invalid request body" }, { status: 400 })]
  }
  try {
    return [schema.parse(raw), null]
  } catch (err: unknown) {
    const e = err as Record<string, unknown>
    const issues = (e.issues ?? e.errors ?? []) as Array<{
      path: Array<string | number>
      message: string
    }>
    return [
      null,
      Response.json(
        {
          error: "validation error",
          details: issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
        },
        { status: 400 },
      ),
    ]
  }
}

export async function createBotForUser(
  req: Request,
  ctx: ApiResourceCreationContext,
): Promise<Response> {
  const [body, err] = await parseJsonWithSchema(req, CommunityBotCreateRequestSchema)
  if (err) return err
  if (requiresExplicitModel(body.runtime) && !body.model?.trim()) {
    return Response.json({ error: "Choose a model before saving" }, { status: 400 })
  }

  const denied = await ctx.beforeCreate?.()
  if (denied) return denied

  const db = getPrimaryDb(ctx.env.DB)

  let capacity = await queries.productPlan.getBotCapacitySummary(db, ctx.userId)
  if (capacity.ownedCount >= capacity.limit) {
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

  const machine = await queries.communityBot.getMachineForOwner(db, body.machineId, ctx.userId)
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

  let created: Awaited<ReturnType<typeof queries.communityBot.createBot>>
  try {
    created = await queries.communityBot.createBot(db, {
      ownerId: ctx.userId,
      name: body.name,
      description: body.description,
      machineId: body.machineId,
      runtime: body.runtime,
      image: body.image ?? null,
      modelName,
      reasoningEffort: effortResolution.canonicalEffort,
    })
  } catch (error) {
    if (!queries.communityBot.isBotEntitlementLimitError(error)) throw error
    capacity = await queries.productPlan.getBotCapacitySummary(db, ctx.userId)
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

  const owner = await queries.user.getUserPublic(db, ctx.userId)
  if (!owner) {
    return Response.json(
      { error: "owner not resolvable — retry after re-authenticating" },
      { status: 500 },
    )
  }

  const { dmIds } = await completeBotCreation(
    ctx.env,
    db,
    ctx.userId,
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
    { greet: body.greet },
  )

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
      },
      dmId: dmIds.get(created.botId) ?? null,
    },
    { status: 201 },
  )
}
