import { nanoid } from "nanoid"
import { formatHandle, makeRuntimeConfig, resolveModelConfig } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { pushBotEventToMachine } from "../bots/bot-push"
import { botGreetingWakePrompt } from "../bots/bot-greeting-prompt"

export interface CompleteBotCreationOptions {
  /** Wake each created bot to send one brief greeting in its owner DM. Defaults to true. */
  greet?: boolean
}

export interface CompleteBotCreationResult {
  dmIds: Map<string, string>
}

export async function completeBotCreation(
  env: Env,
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
  options: CompleteBotCreationOptions = {},
): Promise<CompleteBotCreationResult> {
  const greet = options.greet ?? true
  try {
    await queries.communityFriendship.ensureNewSiblingBotFriendships(db, ownerId, bots.map((bot) => bot.id))
  } catch { }

  const dmIds = new Map<string, string>()
  for (const bot of bots) {
    try {
      const dm = await queries.communityDm.createOrGetDM(db, { userId1: ownerId, userId2: bot.id })
      if (dm?.id) dmIds.set(bot.id, dm.id)
    } catch { }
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
    } catch { }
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
          launchId: nanoid(),
          prompt: botGreetingWakePrompt({
            owner,
            bot: { name: bot.name, description: bot.description },
          }),
        })
      } catch { }
    }
  }

  return { dmIds }
}

export function botCreationFailure(error: unknown, context: Record<string, unknown> = {}) {
  if (error instanceof queries.communityBotCreation.BotCreationError) return Response.json({ error: error.message, code: error.code, ...error.details, ...context }, { status: error.status })
  throw error
}
