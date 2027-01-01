import type { Database } from "../.."
import { communityBotTriggerRequest as requests } from "../../bot-trigger-request-schema"
import { BOT_WEBHOOK_MAX_PER_BOT, BOT_WEBHOOK_PROVIDER_META } from "../../../community/bot-webhook"
import {
  BotTriggerRequestError,
  BotTriggerRequestPayloadSchema,
  type BotTriggerRequestPayload,
  type BotTriggerRequestSubmit,
  type BotTriggerStoredSpec,
} from "../../../community/bot-trigger-request"
import { pickDefined } from "../../../community/owner-approval"
import { getBotWebhookById, listBotWebhookDeliveries, listBotWebhooks } from "./bot-webhook"
import { createOwnerApprovalOps } from "./owner-approval-kernel"

export { BotTriggerRequestError } from "../../../community/bot-trigger-request"

const CREATE_SPEC_OPTIONAL_KEYS = [
  "eventFilter", "payloadFilter", "coalesce", "requireSecret", "feishuRegion", "feishuAppId",
  "accessPolicy", "allowedSenders", "requireMentionInGroups", "accountEmail", "folderOrLabel",
  "outboundPolicy", "readScope",
] as const

const UPDATE_SPEC_OPTIONAL_KEYS = [
  "name", "enabled", "eventFilter", "payloadFilter", "coalesce", "instruction", "requireSecret",
  "rotateCredentials", "updateCredentials", "feishuRegion", "feishuAppId", "accessPolicy",
  "allowedSenders", "requireMentionInGroups", "regeneratePairingCode", "accountEmail",
  "folderOrLabel", "outboundPolicy", "readScope",
] as const

export function projectBotTriggerRequest(row: typeof requests.$inferSelect): BotTriggerRequestPayload {
  return BotTriggerRequestPayloadSchema.parse({
    requestId: row.id,
    status: row.status,
    requesterId: row.requesterId,
    ownerUserId: row.ownerId,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
    action: row.spec.action,
    provider: row.spec.provider,
    category: row.spec.category,
    transport: row.spec.transport,
    targetTriggerId: row.spec.targetTriggerId,
    targetName: row.spec.targetName,
    reason: row.spec.reason,
    ...(row.spec.create ? { create: row.spec.create } : {}),
    ...(row.spec.update ? { update: row.spec.update } : {}),
    ...(row.spec.allowSender ? { allowSender: row.spec.allowSender } : {}),
    result: row.result ?? null,
  })
}

const ops = createOwnerApprovalOps({
  table: requests,
  entity: "bot_trigger",
  allowOwnerAsRequester: false,
  notFoundMessage: "Trigger request not found",
  ErrorClass: BotTriggerRequestError,
  project: projectBotTriggerRequest,
})

export const getBotTriggerRequest = ops.get
export const declineBotTriggerRequest = ops.decline
export const releaseBotTriggerRequestClaim = ops.release
export const finalizeBotTriggerRequestApproval = ops.finalize
export const hydrateBotTriggerRequestsForDmMessages = ops.hydrate

export async function claimBotTriggerRequestForApproval(
  db: Database,
  ownerId: string,
  requestId: string,
): Promise<
  | { kind: "already_decided"; row: typeof requests.$inferSelect }
  | { kind: "claimed"; row: typeof requests.$inferSelect; decisionNonce: string }
> {
  const claimed = await ops.claim(db, ownerId, requestId)
  return claimed.kind === "already_decided"
    ? claimed
    : { kind: "claimed", row: claimed.row, decisionNonce: claimed.decisionNonce }
}

function summarizeRequestContent(spec: BotTriggerStoredSpec): string {
  const label = BOT_WEBHOOK_PROVIDER_META[spec.provider].label
  switch (spec.action) {
    case "create":
      return `Request to create ${label} trigger ${spec.targetName}`
    case "update":
      return `Request to update ${label} trigger ${spec.targetName}`
    case "delete":
      return `Request to delete ${label} trigger ${spec.targetName}`
    case "allow_sender":
      return `Request to allow sender on ${label} trigger ${spec.targetName}`
  }
}

function assertTriggerProposalCompatible(
  meta: (typeof BOT_WEBHOOK_PROVIDER_META)[keyof typeof BOT_WEBHOOK_PROVIDER_META],
  input: {
    payloadFilter?: unknown
    coalesce?: unknown
    accessPolicy?: unknown
    allowedSenders?: unknown
    requireMentionInGroups?: unknown
    requireSecret?: boolean
    rotateCredentials?: boolean
    accountEmail?: unknown
    folderOrLabel?: unknown
    outboundPolicy?: unknown
    readScope?: unknown
  },
) {
  const reject = (message: string, field: string) => {
    throw new BotTriggerRequestError("INVALID_PROPOSAL", message, 400, { field })
  }
  if (meta.transport === "daemon_poll" && input.rotateCredentials === true) {
    reject(
      `${meta.label} triggers do not support credential rotation; use updateCredentials to reconnect`,
      "rotateCredentials",
    )
  }
  if (meta.category !== "webhook" && (input.payloadFilter != null || input.coalesce != null)) {
    reject(
      "Payload filters and coalescing are only supported on webhook triggers",
      input.payloadFilter != null ? "payloadFilter" : "coalesce",
    )
  }
  if (meta.category !== "im" && (input.accessPolicy !== undefined || input.requireMentionInGroups !== undefined)) {
    reject(
      "IM access settings are only supported on IM triggers",
      input.accessPolicy !== undefined ? "accessPolicy" : "requireMentionInGroups",
    )
  }
  if (meta.category !== "im" && meta.category !== "email" && input.allowedSenders !== undefined) {
    reject("Allowed senders are only supported on IM and email triggers", "allowedSenders")
  }
  if (meta.category !== "email") {
    const emailField = (["accountEmail", "folderOrLabel", "outboundPolicy", "readScope"] as const).find(
      (k) => input[k] !== undefined,
    )
    if (emailField) reject("Email settings are only supported on email triggers", emailField)
  }
  if (meta.category === "webhook" && meta.secretMode !== "optional" && input.requireSecret === false) {
    reject(`${meta.label} webhooks require a signing secret`, "requireSecret")
  }
}

export function submitBotTriggerRequest(
  db: Database,
  ownerId: string,
  requesterId: string,
  input: BotTriggerRequestSubmit,
) {
  return ops.submit(db, {
    ownerId,
    requesterId,
    requestId: input.requestId,
    targetMode: "dm_only",
    messageType: "bot_trigger_request",
    clientNoncePrefix: "bot-trigger",
    prepare: async (): Promise<BotTriggerStoredSpec> => {
      if (input.action === "create") {
        const meta = BOT_WEBHOOK_PROVIDER_META[input.provider]
        assertTriggerProposalCompatible(meta, input)
        const { webhooks } = await listBotWebhooks(db, ownerId, requesterId, { includeLastDelivery: false })
        if (webhooks.length >= BOT_WEBHOOK_MAX_PER_BOT) {
          throw new BotTriggerRequestError(
            "TRIGGER_LIMIT_REACHED",
            `Maximum of ${BOT_WEBHOOK_MAX_PER_BOT} triggers per bot reached`,
            400,
          )
        }
        return {
          action: "create",
          provider: input.provider,
          category: meta.category,
          transport: meta.transport,
          targetTriggerId: null,
          targetName: input.name,
          reason: input.reason,
          create: {
            name: input.name,
            instruction: input.instruction,
            ...pickDefined(input, CREATE_SPEC_OPTIONAL_KEYS),
          },
        }
      }

      const target = await getBotWebhookById(db, ownerId, requesterId, input.targetTriggerId)
      if (!target) {
        throw new BotTriggerRequestError("TRIGGER_NOT_FOUND", "Trigger not found for this bot", 404, {
          field: "targetTriggerId",
        })
      }
      const meta = BOT_WEBHOOK_PROVIDER_META[target.provider]
      const base = {
        provider: target.provider,
        category: target.category,
        transport: target.transport,
        targetTriggerId: target.id,
        targetName: target.name,
        reason: input.reason,
      }
      if (input.action === "update") {
        assertTriggerProposalCompatible(meta, input)
        return { ...base, action: "update", update: pickDefined(input, UPDATE_SPEC_OPTIONAL_KEYS) }
      }
      if (input.action === "delete") return { ...base, action: "delete" }
      if (target.category !== "im" && target.category !== "email") {
        throw new BotTriggerRequestError(
          "INVALID_PROPOSAL",
          "Allow-sender is only supported for IM and email triggers",
          400,
          { field: "targetTriggerId" },
        )
      }
      const recentDeliveries = await listBotWebhookDeliveries(db, ownerId, requesterId, target.id, 50)
      const senderMeta = recentDeliveries.find((d) => d.senderId === input.senderId)
      return {
        ...base,
        action: "allow_sender",
        allowSender: {
          senderId: input.senderId,
          ...(senderMeta?.senderLabel ? { senderLabel: senderMeta.senderLabel } : {}),
          ...(senderMeta?.chatLabel ? { chatLabel: senderMeta.chatLabel } : {}),
        },
      }
    },
    buildRow: (base, spec) => ({ ...base, spec, result: null }),
    summarize: summarizeRequestContent,
  })
}
