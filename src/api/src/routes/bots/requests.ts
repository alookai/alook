import {
  BOT_CREATION_BODY_MAX_BYTES,
  BOT_TRIGGER_REQUEST_BODY_MAX_BYTES,
  BOT_WEBHOOK_PROVIDER_META,
  BotCreationDecisionSchema,
  BotCreationSubmitSchema,
  BotTriggerDecisionSchema,
  BotTriggerRequestSubmitSchema,
  BotWebhookCreateSchema,
  BotWebhookUpdateSchema,
  EmailSendApprovalCardCreateSchema,
  V26BotTriggerRequestPayloadSchema,
  findForbiddenBotSecretField,
  formatHandle,
  readBoundedJsonRequest,
  WS_EVENTS,
  type BotTriggerStoredResult,
  type BotWebhookSummary,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { type OwnerAuthEnvelope } from "@alook/shared/owner-auth"
import { Hono } from "hono"
import { requireCommunityActor } from "../../middleware/auth"
import {
  botCreationFailure,
  botTriggerRequestFailure,
  completeBotCreation,
  notifyBotTriggerDecision,
} from "../../services/bot-lifecycle"
import { verifyBotAddedWriteOwnerAuth } from "../../services/bot-owner-profile-auth"
import { toBotWebhookSummary } from "../../services/bot-webhook-crypto"
import {
  executeAllowBotImSender,
  executeCreateBotWebhook,
  executeDeleteBotWebhook,
  executeUpdateBotWebhook,
  getBotMachineContext,
} from "../../services/bot-webhook-mutations"
import { getPrimaryDb } from "../../services/db"
import { broadcastToUserSafe } from "../../services/fanout"
import { dispatchCommittedMessage } from "../../services/message-dispatcher"
import type { AppEnv } from "../../types"
import {
  makeDispatchDeps,
  makeFanoutDeps,
  parseValidatedJsonBody,
  requireBotActor,
  tryGetExecutionCtx,
} from "../route-helpers"

function pickTriggerCredentials(body: {
  signingSecret?: string | null
  botToken?: string
  feishuAppId?: string
  feishuAppSecret?: string
  feishuVerificationToken?: string
  feishuEncryptKey?: string
}) {
  return {
    ...(body.signingSecret !== undefined ? { signingSecret: body.signingSecret } : {}),
    ...(body.botToken !== undefined ? { botToken: body.botToken } : {}),
    ...(body.feishuAppId !== undefined ? { feishuAppId: body.feishuAppId } : {}),
    ...(body.feishuAppSecret !== undefined ? { feishuAppSecret: body.feishuAppSecret } : {}),
    ...(body.feishuVerificationToken !== undefined
      ? { feishuVerificationToken: body.feishuVerificationToken }
      : {}),
    ...(body.feishuEncryptKey !== undefined ? { feishuEncryptKey: body.feishuEncryptKey } : {}),
  }
}

function toStoredTriggerResult(
  webhook: BotWebhookSummary,
  includeBotUsername = true,
): BotTriggerStoredResult {
  return {
    triggerId: webhook.id,
    name: webhook.name,
    provider: webhook.provider,
    category: webhook.category,
    transport: webhook.transport,
    connectionStatus: webhook.connectionStatus,
    ...(includeBotUsername && webhook.botUsername ? { botUsername: webhook.botUsername } : {}),
    ...(webhook.category === "email"
      ? {
          ...(webhook.accountEmail !== undefined ? { accountEmail: webhook.accountEmail } : {}),
          ...(webhook.machineName !== undefined ? { machineName: webhook.machineName } : {}),
          ...(webhook.outboundPolicy !== undefined ? { outboundPolicy: webhook.outboundPolicy } : {}),
        }
      : {}),
  }
}

export const botsRequestRoutes = new Hono<AppEnv>()
  .post("/creation-requests", requireCommunityActor(), async (c) => {
    const gate = requireBotActor(c.get("actor")!)
    if (!gate.ok) return gate.response
    const actor = gate.bot

    const raw = await readBoundedJsonRequest(c.req.raw, BOT_CREATION_BODY_MAX_BYTES)
    if (!raw.ok && raw.reason === "oversized") {
      return c.json({ error: "Creation request is too large", code: "REQUEST_TOO_LARGE" }, 413)
    }
    const parsed = BotCreationSubmitSchema.safeParse(raw.ok ? raw.value : null)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const index =
        issue?.path[0] === "bots" && typeof issue.path[1] === "number"
          ? issue.path[1] + 1
          : undefined
      return c.json(
        {
          error: issue?.message ?? "Invalid creation proposal",
          code:
            issue?.path.at(-1) === "reason" && issue.code === "too_small"
              ? "REASON_REQUIRED"
              : "INVALID_PROPOSAL",
          ...(index ? { itemIndex: index } : {}),
          field: issue?.path.at(-1),
        },
        400,
      )
    }

    const db = getPrimaryDb(c.env.DB)
    try {
      const result = await queries.communityBotCreation.submitCreationRequest(
        db,
        actor.ownerUserId,
        actor.userId,
        parsed.data,
      )
      if (result.isNew) {
        await dispatchCommittedMessage(makeDispatchDeps(c, db), result.row.messageId)
      }
      const targetRef = parsed.data.targetChannelId
        ? await queries.communityAgentInbox?.resolveUnreadNoticeChannel?.(db, { channelId: result.row.channelId }, actor.userId) : null
      const owner = targetRef ? null : await queries.user.getUserPublic(db, actor.ownerUserId)
      return c.json(
        {
          kind: "bot_creation_request",
          requestId: result.row.id,
          status: result.row.status,
          count: result.row.bots.length,
          cardMessageId: result.row.messageId,
          dmRef: targetRef ?? (owner ? `/.dm/${formatHandle(owner.name, owner.discriminator)}` : null),
          hint: "Your owner must approve this request in DM before any bots are created.",
        },
        result.isNew ? 201 : 200,
      )
    } catch (error) {
      return botCreationFailure(error)
    }
  })
  .patch("/creation-requests/:id", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (actor.kind !== "human" || actor.isBot) {
      return c.json({ error: "Only the human owner can decide" }, 403)
    }

    const [body, bodyErr] = await parseValidatedJsonBody(c.req.raw, BotCreationDecisionSchema)
    if (bodyErr) return bodyErr

    const requestId = c.req.param("id")
    const db = getPrimaryDb(c.env.DB)
    try {
      let profileOwnerAuthByBotId: Record<string, OwnerAuthEnvelope> | undefined
      if (body.decision === "approve") {
        const pending = await queries.communityBotCreation.getCreationRequest(db, requestId, {
          ownerId: actor.userId,
        })
        if (pending && pending.status === "pending") {
          const ownerMachines = await queries.communityMachine.listMachinesForUser(db, actor.userId)
          const machines = new Map(ownerMachines.map((machine) => [machine.id, machine]))
          const verified: Record<string, OwnerAuthEnvelope> = {}
          for (const item of pending.bots) {
            const machine = machines.get(item.machineId)
            const ownerSigEnforced = machine?.ownerSecurity?.ownerSigEnforced === true
            const itemAuth = body.ownerAuthByBotId?.[item.itemId] ?? body.ownerAuth
            if (ownerSigEnforced || itemAuth !== undefined) {
              const authCheck = await verifyBotAddedWriteOwnerAuth({
                env: c.env,
                ownerUserId: actor.userId,
                machineId: item.machineId,
                ownerSigEnforced,
                ownerAuth: itemAuth,
                botId: item.itemId,
                name: item.name,
                description: item.description,
                persistProof: true,
              })
              if (!authCheck.ok) {
                return c.json({ error: authCheck.error, code: authCheck.code }, authCheck.status)
              }
              if (authCheck.profileOwnerAuth) verified[item.itemId] = authCheck.profileOwnerAuth
            }
          }
          if (Object.keys(verified).length > 0) profileOwnerAuthByBotId = verified
        }
      }
      const result = await queries.communityBotCreation.decideCreationRequest(
        db,
        actor.userId,
        requestId,
        body.decision,
        profileOwnerAuthByBotId ? { profileOwnerAuthByBotId } : undefined,
      )
      const botCreation = queries.communityBotCreation.projectCreationRequest(result.row)
      if (result.changed && result.row.status === "approved") {
        const owner = await queries.user.getUserPublic(db, actor.userId)
        if (owner) {
          await completeBotCreation(
            c.env,
            db,
            actor.userId,
            owner,
            result.row.bots.flatMap((item) => {
              if (!item.createdBot) return []
              const botOwnerAuth = body.ownerAuthByBotId?.[item.createdBot.id] ?? body.ownerAuth
              return [{
                ...item.createdBot,
                description: item.description,
                machineId: item.machineId,
                ...(botOwnerAuth ? { ownerAuth: botOwnerAuth } : {}),
              }]
            }),
            { executionCtx: tryGetExecutionCtx(c) },
          )
        }
      }
      if (result.changed) {
        void broadcastToUserSafe(makeFanoutDeps(c, db), actor.userId, {
          type: WS_EVENTS.MESSAGE_UPDATED,
          channelId: result.row.channelId,
          messageId: result.row.messageId,
          botCreation,
        })
      }
      return c.json({ botCreation }, 200)
    } catch (error) {
      if (error instanceof queries.communityBotCreation.BotCreationError) {
        const current = await queries.communityBotCreation.getCreationRequest(db, requestId, {
          ownerId: actor.userId,
        })
        return botCreationFailure(error, {
          requestId,
          ...(current ? { status: current.status } : {}),
        })
      }
      return botCreationFailure(error)
    }
  })
  .post("/trigger-requests", requireCommunityActor(), async (c) => {
    const gate = requireBotActor(c.get("actor")!)
    if (!gate.ok) return gate.response

    const raw = await readBoundedJsonRequest(c.req.raw, BOT_TRIGGER_REQUEST_BODY_MAX_BYTES)
    if (!raw.ok && raw.reason === "oversized") {
      return c.json({ error: "Trigger request is too large", code: "REQUEST_TOO_LARGE" }, 413)
    }

    const forbiddenSecret = findForbiddenBotSecretField(raw.ok ? raw.value : null)
    if (forbiddenSecret) {
      return c.json(
        {
          error: `Bots cannot submit secret field "${forbiddenSecret}"; your owner enters API keys and secrets directly on the DM approval card`,
          code: "SECRETS_ENTERED_BY_OWNER_ON_APPROVAL",
          field: forbiddenSecret,
        },
        400,
      )
    }

    const parsed = BotTriggerRequestSubmitSchema.safeParse(raw.ok ? raw.value : null)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const field = issue?.path.at(-1)
      return c.json(
        {
          error: issue?.message ?? "Invalid trigger proposal",
          code:
            field === "reason" && issue?.code === "too_small"
              ? "REASON_REQUIRED"
              : "INVALID_PROPOSAL",
          field,
        },
        400,
      )
    }

    const db = getPrimaryDb(c.env.DB)
    try {
      const result = await queries.communityBotTriggerRequest.submitBotTriggerRequest(
        db,
        gate.bot.ownerUserId,
        gate.bot.userId,
        parsed.data,
      )
      if (result.isNew) {
        await dispatchCommittedMessage(makeDispatchDeps(c, db), result.row.messageId)
      }
      const owner = await queries.user.getUserPublic(db, gate.bot.ownerUserId)
      return c.json(
        {
          kind: "bot_trigger_request",
          requestId: result.row.id,
          status: result.row.status,
          action: result.row.spec.action,
          provider: result.row.spec.provider,
          targetName: result.row.spec.targetName,
          ...(result.row.spec.targetTriggerId
            ? { targetTriggerId: result.row.spec.targetTriggerId }
            : {}),
          cardMessageId: result.row.messageId,
          dmRef: owner ? `/.dm/${formatHandle(owner.name, owner.discriminator)}` : null,
          hint: "Your owner must approve this request in DM (and enter any required API keys/tokens on the approval card) before any trigger changes take effect.",
        },
        result.isNew ? 201 : 200,
      )
    } catch (error) {
      return botTriggerRequestFailure(error)
    }
  })
  .patch("/trigger-requests/:id", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (actor.kind !== "human" || actor.isBot) {
      return c.json({ error: "Only the human owner can decide" }, 403)
    }

    const [body, bodyErr] = await parseValidatedJsonBody(c.req.raw, BotTriggerDecisionSchema)
    if (bodyErr) return bodyErr

    const requestId = c.req.param("id")
    const db = getPrimaryDb(c.env.DB)

    try {
      if (body.decision === "decline") {
        const declined = await queries.communityBotTriggerRequest.declineBotTriggerRequest(
          db,
          actor.userId,
          requestId,
        )
        const botTrigger = queries.communityBotTriggerRequest.projectBotTriggerRequest(declined.row)
        if (declined.changed) {
          const v26Trigger = V26BotTriggerRequestPayloadSchema.safeParse(botTrigger)
          if (v26Trigger.success) {
            void broadcastToUserSafe(makeFanoutDeps(c, db), actor.userId, {
              type: WS_EVENTS.MESSAGE_UPDATED,
              channelId: declined.row.channelId,
              messageId: declined.row.messageId,
              botTrigger: v26Trigger.data,
            })
          }
          await notifyBotTriggerDecision(
            c.env,
            db,
            declined.row.requesterId,
            "declined",
            declined.row.spec.action,
            {
              name: declined.row.spec.targetName,
              provider: declined.row.spec.provider,
              ...(declined.row.spec.targetTriggerId
                ? { triggerId: declined.row.spec.targetTriggerId }
                : {}),
              ...(declined.row.spec.allowSender
                ? { senderId: declined.row.spec.allowSender.senderId }
                : {}),
            },
            null,
          )
        }
        return Response.json({ botTrigger }, { status: 200, headers: { "Cache-Control": "no-store" } })
      }

      const claimed = await queries.communityBotTriggerRequest.claimBotTriggerRequestForApproval(
        db,
        actor.userId,
        requestId,
      )
      if (claimed.kind === "already_decided") {
        const botTrigger = queries.communityBotTriggerRequest.projectBotTriggerRequest(claimed.row)
        return Response.json({ botTrigger }, { status: 200, headers: { "Cache-Control": "no-store" } })
      }

      const { row, decisionNonce } = claimed
      const release = () =>
        queries.communityBotTriggerRequest.releaseBotTriggerRequestClaim(
          db,
          actor.userId,
          requestId,
          decisionNonce,
        )

      try {
        const bot = await queries.communityBot.getBotOwnedBy(db, row.requesterId, actor.userId)
        if (!bot) {
          await release()
          return c.json({ error: "bot not found" }, 404)
        }
        const ownedBot = { id: bot.id, machineId: bot.machineId ?? null }

        let storedResult: BotTriggerStoredResult
        let webhook: BotWebhookSummary | undefined
        let webhookUrl: string | undefined
        let signingSecret: string | null | undefined
        let deleted: boolean | undefined
        let added: boolean | undefined

        if (row.spec.action === "create") {
          const createSpec = row.spec.create
          if (!createSpec) {
            await release()
            return c.json({ error: "Invalid trigger request payload" }, 400)
          }
          const merged = BotWebhookCreateSchema.safeParse({
            ...createSpec,
            provider: row.spec.provider,
            ...pickTriggerCredentials(body),
            ...(body.ownerAuth ? { ownerAuth: body.ownerAuth } : {}),
          })
          if (!merged.success) {
            await release()
            return c.json(
              { error: merged.error.issues[0]?.message ?? "Invalid trigger configuration" },
              400,
            )
          }
          const created = await executeCreateBotWebhook(
            c.env,
            db,
            c.req.raw,
            actor.userId,
            ownedBot,
            merged.data,
          )
          if (!created.ok) {
            await release()
            return c.json({ error: created.error }, created.status)
          }
          webhook = created.webhook
          webhookUrl = created.webhookUrl
          signingSecret = created.signingSecret
          storedResult = toStoredTriggerResult(created.webhook)
        } else if (row.spec.action === "update") {
          const targetId = row.spec.targetTriggerId
          const updateSpec = row.spec.update
          if (!targetId || !updateSpec) {
            await release()
            return c.json({ error: "Invalid trigger update payload" }, 400)
          }
          const { updateCredentials, ...restUpdate } = updateSpec
          const providedCredentials = pickTriggerCredentials(body)
          const meta = BOT_WEBHOOK_PROVIDER_META[row.spec.provider]
          const isDaemonPollCredentialsOnly =
            (row.spec.category === "email" || row.spec.provider === "wechat")
            && updateCredentials === true
            && Object.keys(restUpdate).length === 0
            && Object.keys(providedCredentials).length === 0
          if (isDaemonPollCredentialsOnly) {
            const existing = await queries.communityBotWebhook.getBotWebhookById(
              db,
              actor.userId,
              ownedBot.id,
              targetId,
            )
            if (!existing || existing.provider !== row.spec.provider) {
              await release()
              return c.json({ error: "trigger not found" }, 404)
            }
            const machineContext = await getBotMachineContext(db, actor.userId, ownedBot.machineId)
            webhook = toBotWebhookSummary(existing, null, machineContext)
            storedResult = toStoredTriggerResult(webhook)
          } else {
            const rotateFromGeneratedCreds =
              updateCredentials === true && meta.secretMode === "generated"
            const merged = BotWebhookUpdateSchema.safeParse({
              ...restUpdate,
              ...(rotateFromGeneratedCreds ? { rotateCredentials: true } : {}),
              ...providedCredentials,
              ...(body.ownerAuth ? { ownerAuth: body.ownerAuth } : {}),
            })
            if (!merged.success) {
              await release()
              return c.json(
                {
                  error:
                    merged.error.issues[0]?.message
                    ?? "Provide updated fields or credentials to approve",
                },
                400,
              )
            }
            const updated = await executeUpdateBotWebhook(
              c.env,
              db,
              c.req.raw,
              actor.userId,
              ownedBot,
              targetId,
              merged.data,
            )
            if (!updated.ok) {
              await release()
              return c.json({ error: updated.error }, updated.status)
            }
            webhook = updated.webhook
            webhookUrl = updated.webhookUrl
            signingSecret = updated.signingSecret
            storedResult = toStoredTriggerResult(updated.webhook)
          }
        } else if (row.spec.action === "delete") {
          const targetId = row.spec.targetTriggerId
          if (!targetId) {
            await release()
            return c.json({ error: "Invalid trigger delete payload" }, 400)
          }
          const removed = await executeDeleteBotWebhook(
            c.env,
            db,
            actor.userId,
            ownedBot,
            ownedBot.id,
            targetId,
            body.ownerAuth,
          )
          if (!removed.ok) {
            await release()
            return c.json({ error: removed.error }, removed.status)
          }
          deleted = true
          storedResult = {
            triggerId: removed.existing.id,
            name: removed.existing.name,
            provider: removed.existing.provider,
            category: removed.existing.category,
            transport: removed.existing.transport,
            deleted: true,
          }
        } else {
          const targetId = row.spec.targetTriggerId
          const senderId = row.spec.allowSender?.senderId
          if (!targetId || !senderId) {
            await release()
            return c.json({ error: "Invalid allow-sender payload" }, 400)
          }
          const allowed = await executeAllowBotImSender(
            c.env,
            db,
            actor.userId,
            ownedBot,
            targetId,
            senderId,
            body.ownerAuth,
          )
          if (!allowed.ok) {
            await release()
            return c.json({ error: allowed.error }, allowed.status)
          }
          webhook = allowed.webhook
          added = allowed.added
          storedResult = {
            ...toStoredTriggerResult(allowed.webhook, false),
            added: allowed.added,
            senderId,
          }
        }

        const finalized = await queries.communityBotTriggerRequest.finalizeBotTriggerRequestApproval(
          db,
          actor.userId,
          requestId,
          decisionNonce,
          storedResult,
        )
        const botTrigger = queries.communityBotTriggerRequest.projectBotTriggerRequest(finalized.row)

        if (finalized.changed) {
          const v26Trigger = V26BotTriggerRequestPayloadSchema.safeParse(botTrigger)
          if (v26Trigger.success) {
            void broadcastToUserSafe(makeFanoutDeps(c, db), actor.userId, {
              type: WS_EVENTS.MESSAGE_UPDATED,
              channelId: finalized.row.channelId,
              messageId: finalized.row.messageId,
              botTrigger: v26Trigger.data,
            })
          }
          await notifyBotTriggerDecision(
            c.env,
            db,
            finalized.row.requesterId,
            "approved",
            finalized.row.spec.action,
            {
              name: storedResult.name,
              provider: storedResult.provider,
              triggerId: storedResult.triggerId,
              ...(storedResult.senderId ? { senderId: storedResult.senderId } : {}),
            },
            storedResult,
          )
        }

        const responsePayload: Record<string, unknown> = {
          botTrigger,
          ...(webhook ? { webhook } : {}),
          ...(webhookUrl !== undefined ? { webhookUrl } : {}),
          ...(signingSecret !== undefined ? { signingSecret } : {}),
          ...(webhook?.pairingCode
            ? { pairingCode: webhook.pairingCode, pairingExpiresAt: webhook.pairingExpiresAt }
            : {}),
          ...(deleted ? { deleted: true } : {}),
          ...(added !== undefined ? { added } : {}),
        }
        return Response.json(responsePayload, {
          status: 200,
          headers: { "Cache-Control": "no-store" },
        })
      } catch (error) {
        await release()
        throw error
      }
    } catch (error) {
      if (error instanceof queries.communityBotTriggerRequest.BotTriggerRequestError) {
        const current = await queries.communityBotTriggerRequest.getBotTriggerRequest(
          db,
          requestId,
          { ownerId: actor.userId },
        )
        return botTriggerRequestFailure(error, {
          requestId,
          ...(current ? { status: current.status } : {}),
        })
      }
      return botTriggerRequestFailure(error)
    }
  })
  .post("/email-approvals", requireCommunityActor(), async (c) => {
    const gate = requireBotActor(c.get("actor")!)
    if (!gate.ok) return gate.response
    const [body, bodyErr] = await parseValidatedJsonBody(c.req.raw, EmailSendApprovalCardCreateSchema)
    if (bodyErr) return bodyErr
    const db = getPrimaryDb(c.env.DB)
    const trigger = await queries.communityBotWebhook.getBotWebhookById(
      db,
      gate.bot.ownerUserId,
      gate.bot.userId,
      body.triggerId,
    )
    if (!trigger || trigger.category !== "email") {
      return c.json({ error: "email trigger not found" }, 404)
    }
    const created = await queries.communityBotWebhook.createEmailSendApprovalDmCard(
      db,
      gate.bot.ownerUserId,
      gate.bot.userId,
      {
        kind: "email_send_approval",
        approvalId: body.approvalId,
        triggerId: body.triggerId,
        botId: gate.bot.userId,
        accountEmail: body.accountEmail,
        digest: body.digest,
        summary: body.summary,
        expiresAt: body.expiresAt,
        status: "pending",
      },
    )
    await dispatchCommittedMessage(makeDispatchDeps(c, db), created.messageId)
    const owner = await queries.user.getUserPublic(db, gate.bot.ownerUserId)
    const dmRef = owner ? `/.dm/${formatHandle(owner.name, owner.discriminator)}` : null
    const approvalRef = dmRef && created.seq !== undefined ? `${dmRef}#${created.seq}` : null
    return c.json(
      {
        cardMessageId: created.messageId,
        dmRef,
        approvalRef,
      },
      201,
    )
  })
