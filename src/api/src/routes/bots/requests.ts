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
  pickDefined,
  type BotTriggerRequestPayload,
  type BotTriggerStoredResult,
  type BotWebhookSummary,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { type OwnerAuthEnvelope } from "@alook/shared/owner-auth"
import { Hono } from "hono"
import type { ContentfulStatusCode } from "hono/utils/http-status"
import { apiError } from "../../middleware/api-error"
import { requireCommunityActor } from "../../middleware/auth"
import { completeBotCreation, notifyBotTriggerDecision } from "../../services/bot-lifecycle"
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
import { dispatchCommittedMessage } from "../../services/message-dispatcher"
import type { AppEnv } from "../../types"
import { handleApprovalDecision, handleApprovalSubmit } from "../owner-approval-routes"
import { makeDispatchDeps, parseValidatedJsonBody, requireBotActor, tryGetExecutionCtx } from "../route-helpers"

const TRIGGER_CREDENTIAL_KEYS = [
  "signingSecret",
  "botToken",
  "feishuAppId",
  "feishuAppSecret",
  "feishuVerificationToken",
  "feishuEncryptKey",
] as const

const pickTriggerCredentials = (body: Record<string, unknown>) =>
  pickDefined(body, TRIGGER_CREDENTIAL_KEYS)

function toStoredTriggerResult(webhook: BotWebhookSummary, includeBotUsername = true): BotTriggerStoredResult {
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

function v26TriggerWsUpdate(botTrigger: BotTriggerRequestPayload): Record<string, unknown> | undefined {
  const parsed = V26BotTriggerRequestPayloadSchema.safeParse(botTrigger)
  return parsed.success ? { botTrigger: parsed.data } : undefined
}

export const botsRequestRoutes = new Hono<AppEnv>()
  .post("/creation-requests", requireCommunityActor(), (c) =>
    handleApprovalSubmit(c, {
      maxBytes: BOT_CREATION_BODY_MAX_BYTES,
      tooLargeError: "Creation request is too large",
      invalidProposalError: "Invalid creation proposal",
      schema: BotCreationSubmitSchema,
      formatIssueExtra: (issue) =>
        issue?.path[0] === "bots" && typeof issue.path[1] === "number" ? { itemIndex: issue.path[1] + 1 } : {},
      getTargetChannelId: (input) => input.targetChannelId,
      submit: (db, actor, input) =>
        queries.communityBotCreation.submitCreationRequest(db, actor.ownerUserId, actor.userId, input),
      formatResponse: (row, dmRef) => ({
        kind: "bot_creation_request",
        requestId: row.id,
        status: row.status,
        count: row.bots.length,
        cardMessageId: row.messageId,
        dmRef,
        hint: "Your owner must approve this request in DM before any bots are created.",
      }),
    }),
  )
  .patch("/creation-requests/:id", requireCommunityActor(), (c) =>
    handleApprovalDecision(c, {
      schema: BotCreationDecisionSchema,
      getCurrent: (db, requestId, ownerId) =>
        queries.communityBotCreation.getCreationRequest(db, requestId, { ownerId }),
      execute: async (ctx, db, actor, requestId, body) => {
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
                  env: ctx.env,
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
                  return ctx.json({ error: authCheck.error, code: authCheck.code }, authCheck.status)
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
              ctx.env,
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
              { executionCtx: tryGetExecutionCtx(ctx) },
            )
          }
        }
        return { row: result.row, changed: result.changed, wsUpdate: { botCreation }, responseBody: { botCreation } }
      },
    }),
  )
  .post("/trigger-requests", requireCommunityActor(), (c) =>
    handleApprovalSubmit(c, {
      maxBytes: BOT_TRIGGER_REQUEST_BODY_MAX_BYTES,
      tooLargeError: "Trigger request is too large",
      invalidProposalError: "Invalid trigger proposal",
      schema: BotTriggerRequestSubmitSchema,
      beforeParse: (rawValue) => {
        const forbiddenSecret = findForbiddenBotSecretField(rawValue)
        if (!forbiddenSecret) return null
        return c.json(
          {
            error:
              `Bots cannot submit secret field "${forbiddenSecret}"; ` +
              "your owner enters API keys and secrets directly on the DM approval card",
            code: "SECRETS_ENTERED_BY_OWNER_ON_APPROVAL",
            field: forbiddenSecret,
          },
          400,
        )
      },
      submit: (db, actor, input) =>
        queries.communityBotTriggerRequest.submitBotTriggerRequest(db, actor.ownerUserId, actor.userId, input),
      formatResponse: (row, dmRef) => ({
        kind: "bot_trigger_request",
        requestId: row.id,
        status: row.status,
        action: row.spec.action,
        provider: row.spec.provider,
        targetName: row.spec.targetName,
        ...(row.spec.targetTriggerId ? { targetTriggerId: row.spec.targetTriggerId } : {}),
        cardMessageId: row.messageId,
        dmRef,
        hint:
          "Your owner must approve this request in DM (and enter any required API keys/tokens " +
          "on the approval card) before any trigger changes take effect.",
      }),
    }),
  )
  .patch("/trigger-requests/:id", requireCommunityActor(), (c) =>
    handleApprovalDecision(c, {
      schema: BotTriggerDecisionSchema,
      noStore: true,
      getCurrent: (db, requestId, ownerId) =>
        queries.communityBotTriggerRequest.getBotTriggerRequest(db, requestId, { ownerId }),
      execute: async (ctx, db, actor, requestId, body) => {
        const finishDecision = async (
          row: Awaited<ReturnType<typeof queries.communityBotTriggerRequest.declineBotTriggerRequest>>["row"],
          changed: boolean,
          decision: "approved" | "declined",
          storedResult: BotTriggerStoredResult | null,
          extraResponse: Record<string, unknown> = {},
        ) => {
          const botTrigger = queries.communityBotTriggerRequest.projectBotTriggerRequest(row)
          if (changed) {
            const target = storedResult
              ? {
                  name: storedResult.name,
                  provider: storedResult.provider,
                  triggerId: storedResult.triggerId,
                  ...(storedResult.senderId ? { senderId: storedResult.senderId } : {}),
                }
              : {
                  name: row.spec.targetName,
                  provider: row.spec.provider,
                  ...(row.spec.targetTriggerId ? { triggerId: row.spec.targetTriggerId } : {}),
                  ...(row.spec.allowSender ? { senderId: row.spec.allowSender.senderId } : {}),
                }
            await notifyBotTriggerDecision(
              ctx.env,
              db,
              row.requesterId,
              decision,
              row.spec.action,
              target,
              storedResult,
            )
          }
          return {
            row,
            changed,
            wsUpdate: v26TriggerWsUpdate(botTrigger),
            responseBody: { botTrigger, ...extraResponse },
          }
        }

        if (body.decision === "decline") {
          const declined = await queries.communityBotTriggerRequest.declineBotTriggerRequest(
            db,
            actor.userId,
            requestId,
          )
          return finishDecision(declined.row, declined.changed, "declined", null)
        }

        const claimed = await queries.communityBotTriggerRequest.claimBotTriggerRequestForApproval(
          db,
          actor.userId,
          requestId,
        )
        if (claimed.kind === "already_decided") {
          const botTrigger = queries.communityBotTriggerRequest.projectBotTriggerRequest(claimed.row)
          return { row: claimed.row, changed: false, responseBody: { botTrigger } }
        }

        const { row, decisionNonce } = claimed
        const release = () =>
          queries.communityBotTriggerRequest.releaseBotTriggerRequestClaim(db, actor.userId, requestId, decisionNonce)
        const fail = async (error: string, status: ContentfulStatusCode) => {
          await release()
          return ctx.json({ error }, status)
        }

        try {
          const bot = await queries.communityBot.getBotOwnedBy(db, row.requesterId, actor.userId)
          if (!bot) return fail("bot not found", 404)
          const ownedBot = { id: bot.id, machineId: bot.machineId ?? null }

          let storedResult: BotTriggerStoredResult
          let webhook: BotWebhookSummary | undefined
          let webhookUrl: string | undefined
          let signingSecret: string | null | undefined
          let deleted: boolean | undefined
          let added: boolean | undefined

          if (row.spec.action === "create") {
            const createSpec = row.spec.create
            if (!createSpec) return fail("Invalid trigger request payload", 400)
            const merged = BotWebhookCreateSchema.safeParse({
              ...createSpec,
              provider: row.spec.provider,
              ...pickTriggerCredentials(body),
              ...(body.ownerAuth ? { ownerAuth: body.ownerAuth } : {}),
            })
            if (!merged.success) return fail(merged.error.issues[0]?.message ?? "Invalid trigger configuration", 400)
            const created = await executeCreateBotWebhook(ctx.env, db, ctx.req.raw, actor.userId, ownedBot, merged.data)
            if (!created.ok) return fail(created.error, created.status)
            webhook = created.webhook
            webhookUrl = created.webhookUrl
            signingSecret = created.signingSecret
            storedResult = toStoredTriggerResult(created.webhook)
          } else if (row.spec.action === "update") {
            const targetId = row.spec.targetTriggerId
            const updateSpec = row.spec.update
            if (!targetId || !updateSpec) return fail("Invalid trigger update payload", 400)
            const { updateCredentials, ...restUpdate } = updateSpec
            const providedCredentials = pickTriggerCredentials(body)
            const meta = BOT_WEBHOOK_PROVIDER_META[row.spec.provider]
            const isDaemonPollCredentialsOnly =
              (row.spec.category === "email" || row.spec.provider === "wechat") &&
              updateCredentials === true &&
              Object.keys(restUpdate).length === 0 &&
              Object.keys(providedCredentials).length === 0
            if (isDaemonPollCredentialsOnly) {
              const existing = await queries.communityBotWebhook.getBotWebhookById(
                db,
                actor.userId,
                ownedBot.id,
                targetId,
              )
              if (!existing || existing.provider !== row.spec.provider) return fail("trigger not found", 404)
              const machineContext = await getBotMachineContext(db, actor.userId, ownedBot.machineId)
              webhook = toBotWebhookSummary(existing, null, machineContext)
              storedResult = toStoredTriggerResult(webhook)
            } else {
              const rotateFromGeneratedCreds = updateCredentials === true && meta.secretMode === "generated"
              const merged = BotWebhookUpdateSchema.safeParse({
                ...restUpdate,
                ...(rotateFromGeneratedCreds ? { rotateCredentials: true } : {}),
                ...providedCredentials,
                ...(body.ownerAuth ? { ownerAuth: body.ownerAuth } : {}),
              })
              if (!merged.success) {
                return fail(merged.error.issues[0]?.message ?? "Provide updated fields or credentials to approve", 400)
              }
              const updated = await executeUpdateBotWebhook(
                ctx.env,
                db,
                ctx.req.raw,
                actor.userId,
                ownedBot,
                targetId,
                merged.data,
              )
              if (!updated.ok) return fail(updated.error, updated.status)
              webhook = updated.webhook
              webhookUrl = updated.webhookUrl
              signingSecret = updated.signingSecret
              storedResult = toStoredTriggerResult(updated.webhook)
            }
          } else if (row.spec.action === "delete") {
            const targetId = row.spec.targetTriggerId
            if (!targetId) return fail("Invalid trigger delete payload", 400)
            const removed = await executeDeleteBotWebhook(
              ctx.env,
              db,
              actor.userId,
              ownedBot,
              ownedBot.id,
              targetId,
              body.ownerAuth,
            )
            if (!removed.ok) return fail(removed.error, removed.status)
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
            if (!targetId || !senderId) return fail("Invalid allow-sender payload", 400)
            const allowed = await executeAllowBotImSender(
              ctx.env,
              db,
              actor.userId,
              ownedBot,
              targetId,
              senderId,
              body.ownerAuth,
            )
            if (!allowed.ok) return fail(allowed.error, allowed.status)
            webhook = allowed.webhook
            added = allowed.added
            storedResult = { ...toStoredTriggerResult(allowed.webhook, false), added: allowed.added, senderId }
          }

          const finalized = await queries.communityBotTriggerRequest.finalizeBotTriggerRequestApproval(
            db,
            actor.userId,
            requestId,
            decisionNonce,
            storedResult,
          )
          return finishDecision(finalized.row, finalized.changed, "approved", storedResult, {
            ...(webhook ? { webhook } : {}),
            ...(webhookUrl !== undefined ? { webhookUrl } : {}),
            ...(signingSecret !== undefined ? { signingSecret } : {}),
            ...(webhook?.pairingCode
              ? { pairingCode: webhook.pairingCode, pairingExpiresAt: webhook.pairingExpiresAt }
              : {}),
            ...(deleted ? { deleted: true } : {}),
            ...(added !== undefined ? { added } : {}),
          })
        } catch (error) {
          await release()
          throw error
        }
      },
    }),
  )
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
      return apiError(c, 404, "email_trigger_not_found", "email trigger not found")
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
    return c.json({ cardMessageId: created.messageId, dmRef, approvalRef }, 201)
  })
