import {
  formatHandle,
  makeRuntimeConfig,
  resolveModelConfig,
  type BotCreationPayload,
  type BotTriggerRequestPayload,
  type ServerSetupPayload,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { pushBotEventToMachine } from "./bot-push"
import { generateApiId } from "./member-dto"
import type { ApiWsDoEnv } from "./ws-do-client"

export async function hydrateDmApprovalCards(
  db: Database,
  rows: readonly { id: string; type: string | null }[],
  viewerId: string,
  enabled = true,
) {
  const creationIds: string[] = []
  const setupIds: string[] = []
  const triggerIds: string[] = []
  if (enabled) {
    for (const row of rows) {
      if (row.type === "bot_creation_request") creationIds.push(row.id)
      else if (row.type === "server_setup_request") setupIds.push(row.id)
      else if (row.type === "bot_trigger_request") triggerIds.push(row.id)
    }
  }
  const [botCreationByMessageId, serverSetupByMessageId, botTriggerByMessageId] = await Promise.all([
    creationIds.length > 0
      ? queries.communityBotCreation.hydrateCreationRequestsForDmMessages(db, creationIds, viewerId)
      : new Map<string, BotCreationPayload>(),
    setupIds.length > 0
      ? queries.communityServerSetup.hydrateServerSetupRequestsForDmMessages(db, setupIds, viewerId)
      : new Map<string, ServerSetupPayload>(),
    triggerIds.length > 0
      ? queries.communityBotTriggerRequest.hydrateBotTriggerRequestsForDmMessages(db, triggerIds, viewerId)
      : new Map<string, BotTriggerRequestPayload>(),
  ])
  return { botCreationByMessageId, serverSetupByMessageId, botTriggerByMessageId }
}

export async function wakeBotWithPrompt(
  env: ApiWsDoEnv,
  db: Database,
  botId: string,
  prompt: string,
  prefetchedWakeContext?: Awaited<ReturnType<typeof queries.communityBot.getBotWakeContext>>,
  delivery?: "next_turn",
) {
  try {
    const wakeContext =
      prefetchedWakeContext ?? (await queries.communityBot.getBotWakeContext(db, botId))
    if (wakeContext.state !== "ready") return
    await pushBotEventToMachine(env, wakeContext.machineId, {
      type: "agent:event",
      agentId: botId,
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
      ...(delivery ? { delivery } : {}),
    })
  } catch {
    // Best-effort wake; the caller's state change is already committed.
  }
}
