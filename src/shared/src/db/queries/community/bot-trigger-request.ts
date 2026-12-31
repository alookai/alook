import { and, eq, exists, inArray, isNull, or, sql } from "drizzle-orm"
import { nanoid } from "nanoid"
import type { Database } from "../.."
import { communityBotTriggerRequest as requests } from "../../bot-trigger-request-schema"
import { communityMessage } from "../../community-schema"
import { user } from "../../schema"
import {
  BOT_WEBHOOK_MAX_PER_BOT,
  BOT_WEBHOOK_PROVIDER_META,
} from "../../../community/bot-webhook"
import {
  BotTriggerRequestError,
  BotTriggerRequestPayloadSchema,
  type BotTriggerRequestPayload,
  type BotTriggerRequestSubmit,
  type BotTriggerStoredResult,
  type BotTriggerStoredSpec,
} from "../../../community/bot-trigger-request"
import { canTransitionBotTrigger, assertValidBotTriggerTransition } from "../../../community/state-machines"
import { createOrGetDM } from "./dm"
import { createMessage } from "./message"
import { getBotWebhookById, listBotWebhookDeliveries, listBotWebhooks } from "./bot-webhook"
import { jsonTextSet } from "../json-set"

export { BotTriggerRequestError } from "../../../community/bot-trigger-request"

async function assertRequesterAndOwner(db: Database, ownerId: string, requesterId: string) {
  const [requesters, owners] = await Promise.all([
    db.select({ id: user.id })
      .from(user)
      .where(and(eq(user.id, requesterId), eq(user.ownerUserId, ownerId), eq(user.isBot, true), isNull(user.deletedAt)))
      .limit(1),
    db.select({ id: user.id })
      .from(user)
      .where(and(eq(user.id, ownerId), eq(user.isBot, false), isNull(user.deletedAt)))
      .limit(1),
  ])
  if (!requesters[0] || !owners[0]) {
    throw new BotTriggerRequestError("REQUESTER_UNAVAILABLE", "Requesting bot or owner is unavailable", 409)
  }
}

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

export async function getBotTriggerRequest(
  db: Database,
  requestId: string,
  scope: { ownerId: string } | { requesterId: string },
) {
  const rows = await db
    .select({ request: requests })
    .from(requests)
    .innerJoin(communityMessage, and(eq(communityMessage.id, requests.messageId), isNull(communityMessage.deletedAt)))
    .where(and(
      eq(requests.id, requestId),
      "ownerId" in scope ? eq(requests.ownerId, scope.ownerId) : eq(requests.requesterId, scope.requesterId),
    ))
    .limit(1)
  return rows[0]?.request ?? null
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
  if (meta.transport === "daemon_poll" && input.rotateCredentials === true) {
    throw new BotTriggerRequestError(
      "INVALID_PROPOSAL",
      `${meta.label} triggers do not support credential rotation; use updateCredentials to reconnect`,
      400,
      { field: "rotateCredentials" },
    )
  }
  if (meta.category !== "webhook" && (input.payloadFilter != null || input.coalesce != null)) {
    throw new BotTriggerRequestError(
      "INVALID_PROPOSAL",
      "Payload filters and coalescing are only supported on webhook triggers",
      400,
      { field: input.payloadFilter != null ? "payloadFilter" : "coalesce" },
    )
  }
  if (
    meta.category !== "im"
    && (input.accessPolicy !== undefined || input.requireMentionInGroups !== undefined)
  ) {
    throw new BotTriggerRequestError(
      "INVALID_PROPOSAL",
      "IM access settings are only supported on IM triggers",
      400,
      { field: input.accessPolicy !== undefined ? "accessPolicy" : "requireMentionInGroups" },
    )
  }
  if (meta.category !== "im" && meta.category !== "email" && input.allowedSenders !== undefined) {
    throw new BotTriggerRequestError(
      "INVALID_PROPOSAL",
      "Allowed senders are only supported on IM and email triggers",
      400,
      { field: "allowedSenders" },
    )
  }
  if (
    meta.category !== "email"
    && (
      input.accountEmail !== undefined
      || input.folderOrLabel !== undefined
      || input.outboundPolicy !== undefined
      || input.readScope !== undefined
    )
  ) {
    throw new BotTriggerRequestError(
      "INVALID_PROPOSAL",
      "Email settings are only supported on email triggers",
      400,
      {
        field:
          input.accountEmail !== undefined
            ? "accountEmail"
            : input.folderOrLabel !== undefined
              ? "folderOrLabel"
              : input.outboundPolicy !== undefined
                ? "outboundPolicy"
                : "readScope",
      },
    )
  }
  if (meta.category === "webhook" && meta.secretMode !== "optional" && input.requireSecret === false) {
    throw new BotTriggerRequestError(
      "INVALID_PROPOSAL",
      `${meta.label} webhooks require a signing secret`,
      400,
      { field: "requireSecret" },
    )
  }
}

function liveMessageExists(db: Database, messageId: string) {
  return exists(
    db
      .select({ id: communityMessage.id })
      .from(communityMessage)
      .where(and(eq(communityMessage.id, messageId), isNull(communityMessage.deletedAt))),
  )
}

export async function submitBotTriggerRequest(
  db: Database,
  ownerId: string,
  requesterId: string,
  input: BotTriggerRequestSubmit,
) {
  const existing = await getBotTriggerRequest(db, input.requestId, { requesterId })
  if (existing) return { row: existing, isNew: false }

  await assertRequesterAndOwner(db, ownerId, requesterId)

  let spec: BotTriggerStoredSpec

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
    spec = {
      action: "create",
      provider: input.provider,
      category: meta.category,
      transport: meta.transport,
      targetTriggerId: null,
      targetName: input.name,
      reason: input.reason,
      create: {
        name: input.name,
        ...(input.eventFilter !== undefined ? { eventFilter: input.eventFilter } : {}),
        ...(input.payloadFilter !== undefined ? { payloadFilter: input.payloadFilter } : {}),
        ...(input.coalesce !== undefined ? { coalesce: input.coalesce } : {}),
        instruction: input.instruction,
        ...(input.requireSecret !== undefined ? { requireSecret: input.requireSecret } : {}),
        ...(input.feishuRegion !== undefined ? { feishuRegion: input.feishuRegion } : {}),
        ...(input.feishuAppId !== undefined ? { feishuAppId: input.feishuAppId } : {}),
        ...(input.accessPolicy !== undefined ? { accessPolicy: input.accessPolicy } : {}),
        ...(input.allowedSenders !== undefined ? { allowedSenders: input.allowedSenders } : {}),
        ...(input.requireMentionInGroups !== undefined ? { requireMentionInGroups: input.requireMentionInGroups } : {}),
        ...(input.accountEmail !== undefined ? { accountEmail: input.accountEmail } : {}),
        ...(input.folderOrLabel !== undefined ? { folderOrLabel: input.folderOrLabel } : {}),
        ...(input.outboundPolicy !== undefined ? { outboundPolicy: input.outboundPolicy } : {}),
        ...(input.readScope !== undefined ? { readScope: input.readScope } : {}),
      },
    }
  } else {
    const target = await getBotWebhookById(db, ownerId, requesterId, input.targetTriggerId)
    if (!target) {
      throw new BotTriggerRequestError(
        "TRIGGER_NOT_FOUND",
        "Trigger not found for this bot",
        404,
        { field: "targetTriggerId" },
      )
    }
    const meta = BOT_WEBHOOK_PROVIDER_META[target.provider]

    if (input.action === "update") {
      assertTriggerProposalCompatible(meta, input)
      spec = {
        action: "update",
        provider: target.provider,
        category: target.category,
        transport: target.transport,
        targetTriggerId: target.id,
        targetName: target.name,
        reason: input.reason,
        update: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.eventFilter !== undefined ? { eventFilter: input.eventFilter } : {}),
          ...(input.payloadFilter !== undefined ? { payloadFilter: input.payloadFilter } : {}),
          ...(input.coalesce !== undefined ? { coalesce: input.coalesce } : {}),
          ...(input.instruction !== undefined ? { instruction: input.instruction } : {}),
          ...(input.requireSecret !== undefined ? { requireSecret: input.requireSecret } : {}),
          ...(input.rotateCredentials !== undefined ? { rotateCredentials: input.rotateCredentials } : {}),
          ...(input.updateCredentials !== undefined ? { updateCredentials: input.updateCredentials } : {}),
          ...(input.feishuRegion !== undefined ? { feishuRegion: input.feishuRegion } : {}),
          ...(input.feishuAppId !== undefined ? { feishuAppId: input.feishuAppId } : {}),
          ...(input.accessPolicy !== undefined ? { accessPolicy: input.accessPolicy } : {}),
          ...(input.allowedSenders !== undefined ? { allowedSenders: input.allowedSenders } : {}),
          ...(input.requireMentionInGroups !== undefined ? { requireMentionInGroups: input.requireMentionInGroups } : {}),
          ...(input.regeneratePairingCode !== undefined ? { regeneratePairingCode: input.regeneratePairingCode } : {}),
          ...(input.accountEmail !== undefined ? { accountEmail: input.accountEmail } : {}),
          ...(input.folderOrLabel !== undefined ? { folderOrLabel: input.folderOrLabel } : {}),
          ...(input.outboundPolicy !== undefined ? { outboundPolicy: input.outboundPolicy } : {}),
          ...(input.readScope !== undefined ? { readScope: input.readScope } : {}),
        },
      }
    } else if (input.action === "delete") {
      spec = {
        action: "delete",
        provider: target.provider,
        category: target.category,
        transport: target.transport,
        targetTriggerId: target.id,
        targetName: target.name,
        reason: input.reason,
      }
    } else {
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
      spec = {
        action: "allow_sender",
        provider: target.provider,
        category: target.category,
        transport: target.transport,
        targetTriggerId: target.id,
        targetName: target.name,
        reason: input.reason,
        allowSender: {
          senderId: input.senderId,
          ...(senderMeta?.senderLabel ? { senderLabel: senderMeta.senderLabel } : {}),
          ...(senderMeta?.chatLabel ? { chatLabel: senderMeta.chatLabel } : {}),
        },
      }
    }
  }

  const dm = await createOrGetDM(db, { userId1: ownerId, userId2: requesterId })
  const messageId = nanoid()
  const row: typeof requests.$inferInsert = {
    id: input.requestId,
    requesterId,
    ownerId,
    channelId: dm.id,
    messageId,
    status: "pending",
    spec,
    result: null,
    decisionNonce: null,
    createdAt: new Date().toISOString(),
    resolvedAt: null,
  }

  try {
    await createMessage(db, {
      id: messageId,
      authorId: requesterId,
      channelId: dm.id,
      content: summarizeRequestContent(spec),
      type: "bot_trigger_request",
      clientNonce: `bot-trigger:${input.requestId}`,
      extraStatements: [db.insert(requests).values(row)],
    })
  } catch (error) {
    const winner = await getBotTriggerRequest(db, input.requestId, { requesterId })
    if (winner) return { row: winner, isNew: false }
    throw error
  }

  return { row: (await getBotTriggerRequest(db, input.requestId, { requesterId }))!, isNew: true }
}

export async function declineBotTriggerRequest(
  db: Database,
  ownerId: string,
  requestId: string,
) {
  const row = await getBotTriggerRequest(db, requestId, { ownerId })
  if (!row) throw new BotTriggerRequestError("REQUEST_NOT_FOUND", "Trigger request not found", 404)
  if (!canTransitionBotTrigger(row.status, "declined")) return { row, changed: false }
  assertValidBotTriggerTransition("pending", "declined")

  const now = new Date().toISOString()
  const changed = await db
    .update(requests)
    .set({ status: "declined", resolvedAt: now })
    .where(and(
      eq(requests.id, requestId),
      eq(requests.ownerId, ownerId),
      eq(requests.status, "pending"),
      isNull(requests.decisionNonce),
      liveMessageExists(db, row.messageId),
    ))
    .returning({ id: requests.id })

  const latest = await getBotTriggerRequest(db, requestId, { ownerId })
  if (!latest) throw new BotTriggerRequestError("REQUEST_NOT_FOUND", "Trigger request not found", 404)
  if (changed.length === 0 && latest.status === "pending" && latest.decisionNonce !== null) {
    throw new BotTriggerRequestError("DECISION_IN_PROGRESS", "Approval is already in progress", 409)
  }
  return { row: latest, changed: changed.length > 0 }
}

export async function claimBotTriggerRequestForApproval(
  db: Database,
  ownerId: string,
  requestId: string,
): Promise<
  | { kind: "already_decided"; row: typeof requests.$inferSelect }
  | { kind: "claimed"; row: typeof requests.$inferSelect; decisionNonce: string }
> {
  const row = await getBotTriggerRequest(db, requestId, { ownerId })
  if (!row) throw new BotTriggerRequestError("REQUEST_NOT_FOUND", "Trigger request not found", 404)
  if (!canTransitionBotTrigger(row.status, "approved")) return { kind: "already_decided", row }
  assertValidBotTriggerTransition("pending", "approved")
  await assertRequesterAndOwner(db, ownerId, row.requesterId)

  const decisionNonce = nanoid()
  const validOwner = exists(
    db.select({ id: user.id }).from(user).where(and(eq(user.id, ownerId), eq(user.isBot, false), isNull(user.deletedAt))),
  )
  const validRequester = exists(
    db.select({ id: user.id }).from(user).where(and(eq(user.id, row.requesterId), eq(user.ownerUserId, ownerId), eq(user.isBot, true), isNull(user.deletedAt))),
  )

  const claimed = await db
    .update(requests)
    .set({ decisionNonce })
    .where(and(
      eq(requests.id, requestId),
      eq(requests.ownerId, ownerId),
      eq(requests.status, "pending"),
      isNull(requests.decisionNonce),
      validOwner,
      validRequester,
      liveMessageExists(db, row.messageId),
    ))
    .returning({ id: requests.id })

  if (claimed.length === 0) {
    const latest = await getBotTriggerRequest(db, requestId, { ownerId })
    if (!latest) throw new BotTriggerRequestError("REQUEST_NOT_FOUND", "Trigger request not found", 404)
    if (latest.status !== "pending") return { kind: "already_decided", row: latest }
    throw new BotTriggerRequestError("DECISION_IN_PROGRESS", "Approval is already in progress", 409)
  }

  return { kind: "claimed", row: { ...row, decisionNonce }, decisionNonce }
}

export async function releaseBotTriggerRequestClaim(
  db: Database,
  ownerId: string,
  requestId: string,
  decisionNonce: string,
): Promise<void> {
  await db
    .update(requests)
    .set({ decisionNonce: null })
    .where(and(
      eq(requests.id, requestId),
      eq(requests.ownerId, ownerId),
      eq(requests.status, "pending"),
      eq(requests.decisionNonce, decisionNonce),
    ))
}

export async function finalizeBotTriggerRequestApproval(
  db: Database,
  ownerId: string,
  requestId: string,
  decisionNonce: string,
  result: BotTriggerStoredResult,
) {
  const now = new Date().toISOString()
  const updated = await db
    .update(requests)
    .set({ status: "approved", result, resolvedAt: now })
    .where(and(
      eq(requests.id, requestId),
      eq(requests.ownerId, ownerId),
      eq(requests.status, "pending"),
      eq(requests.decisionNonce, decisionNonce),
    ))
    .returning({ id: requests.id })
  const latest = await getBotTriggerRequest(db, requestId, { ownerId })
  if (!latest) throw new BotTriggerRequestError("REQUEST_NOT_FOUND", "Trigger request not found", 404)
  return { row: latest, changed: updated.length > 0 }
}

export async function hydrateBotTriggerRequestsForDmMessages(
  db: Database,
  messageIds: string[],
  viewerId: string,
) {
  if (!messageIds.length) return new Map<string, BotTriggerRequestPayload>()
  // Unary `+` keeps SQLite on the UNIQUE `message_id` index instead of running a
  // MULTI-INDEX OR scan across the viewer's full owner/requester request history.
  const rows = await db
    .select()
    .from(requests)
    .where(
      and(
        inArray(requests.messageId, jsonTextSet(db, messageIds)),
        or(sql`+${requests.ownerId} = ${viewerId}`, sql`+${requests.requesterId} = ${viewerId}`),
      ),
    )
  return new Map(rows.map((row) => [row.messageId, projectBotTriggerRequest(row)]))
}
