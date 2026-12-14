import { BOT_WEBHOOK_PROVIDER_META, formatHandle, makeRuntimeConfig, resolveModelConfig, type BotTriggerRequestAction, type BotTriggerStoredResult } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { nanoid } from "nanoid"
import { pushBotEventToMachine } from "../bots/bot-push"

export async function notifyBotTriggerDecision(
  env: Env,
  db: Database,
  requesterId: string,
  decision: "approved" | "declined",
  action: BotTriggerRequestAction,
  resultOrSpec: { name: string; provider: keyof typeof BOT_WEBHOOK_PROVIDER_META; triggerId?: string; senderId?: string },
  result?: BotTriggerStoredResult | null,
) {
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
      launchId: nanoid(),
      prompt,
    })
  } catch {
    // Best-effort wake; the approval decision is already committed.
  }
}

export function botTriggerRequestFailure(error: unknown, context: Record<string, unknown> = {}) {
  if (error instanceof queries.communityBotTriggerRequest.BotTriggerRequestError) {
    return Response.json(
      { error: error.message, code: error.code, ...error.details, ...context },
      { status: error.status },
    )
  }
  throw error
}
