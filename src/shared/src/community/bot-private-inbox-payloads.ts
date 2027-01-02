import type { ChannelRef, HostCommand } from "./cli-contract"
import { resolveModelConfig } from "./bot-model"
import { makeRuntimeConfig } from "../runtime-config"
import { formatHandle } from "../lib/discriminator"
import type * as communityBot from "../db/queries/community/bot"
import type { WakeTriggerPayload } from "../db/queries/community/bot-audit-log"
import type { StoredBotPrivateInboxEvent } from "../db/queries/community/bot-private-inbox"
import type * as communityBotWebhook from "../db/queries/community/bot-webhook"
import type * as communitySchedule from "../db/queries/community/schedule"

export type AgentEventCommand = Extract<HostCommand, { type: "agent:event" }>
export type ReadyBotWakeCtx = Extract<
  Awaited<ReturnType<typeof communityBot.getBotWakeContext>>,
  { state: "ready" }
>

export function buildAgentEventCommand(
  botCtx: ReadyBotWakeCtx,
  launchId: string,
  prompt: string,
): AgentEventCommand {
  return {
    type: "agent:event",
    agentId: botCtx.botUserId,
    config: makeRuntimeConfig({
      runtime: botCtx.runtime,
      model: resolveModelConfig(botCtx.modelName),
      reasoningEffort: botCtx.reasoningEffort ?? undefined,
      runtimeConfigRevision: botCtx.runtimeConfigRevision,
      agentName: botCtx.name,
      agentHandle: `@${formatHandle(botCtx.name, botCtx.discriminator)}`,
    }),
    launchId,
    prompt,
  }
}

export function buildWebhookOrPageAuditPayload(
  event: StoredBotPrivateInboxEvent,
  webhook: communityBotWebhook.StoredBotWebhook | null,
): WakeTriggerPayload {
  const triggerName = (
    event.sourceKind === "page"
      ? event.chatLabel?.trim() || "Alook Page"
      : webhook?.name.trim() || "Trigger"
  ).slice(0, 120)
  const provider = (
    event.sourceKind === "page" ? "alook-page" : webhook?.provider || "generic"
  ).slice(0, 64)
  const eventType = (event.eventType.trim() || "event").slice(0, 120)
  const summary = (event.summary.trim() || eventType || "Trigger event").slice(0, 240)
  const imPlatform =
    webhook !== null &&
    webhook.category === "im" &&
    (webhook.provider === "telegram" ||
      webhook.provider === "feishu" ||
      webhook.provider === "lark" ||
      webhook.provider === "slack" ||
      webhook.provider === "wechat")
      ? webhook.provider === "feishu" && webhook.config.region === "global"
        ? "lark"
        : webhook.provider
      : null
  if (imPlatform) {
    return {
      reason: "im",
      triggerId: event.sourceId,
      triggerName,
      platform: imPlatform,
      senderLabel: (
        event.senderLabel?.trim() || event.senderId?.trim() || "Unknown sender"
      ).slice(0, 120),
      ...(event.chatLabel?.trim() ? { chatLabel: event.chatLabel.trim().slice(0, 120) } : {}),
      summary,
    }
  }
  return { reason: "webhook", triggerId: event.sourceId, triggerName, provider, eventType, summary }
}

export function buildScheduleAuditPayload(
  run: communitySchedule.StoredScheduleRun,
  channelRef: ChannelRef | null,
  seq: number | null,
): WakeTriggerPayload {
  return {
    reason: "schedule",
    scheduleId: run.eventId,
    runId: run.id,
    title: (run.titleSnapshot.trim() || "Scheduled task").slice(0, 200),
    ...(channelRef ? { channel: channelRef } : {}),
    ...(typeof seq === "number" && seq > 0 ? { seq } : {}),
  }
}
