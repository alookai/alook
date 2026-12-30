"use client"

import { useQueryClient } from "@tanstack/react-query"
import { z } from "zod"
import {
  BotImQrStartResponseSchema,
  BotTriggerDecisionSchema,
  BotTriggerRequestPayloadSchema,
  BotWebhookSummarySchema,
  BotWebhookUpdateResponseSchema,
  EmailConnectResultSchema,
  EmailSendApprovalDecideRequestSchema,
  V26BotTriggerRequestPayloadSchema,
  type BotImQrStartResponse,
  type BotImQrStatusResponse,
  type BotTriggerDecisionInput,
  type BotTriggerRequestPayload,
  type BotWebhookSummary,
  type BotWebhookUpdateResponse,
  type EmailConnectRequest,
  type EmailConnectResult,
  type EmailSendApprovalEmbed,
} from "@alook/shared"
import { completeCommunityPublication, publishCommunityMessageFields } from "@/lib/community-db/sync"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { isOwnerSigningActive, withOwnerSign, type OwnerSignSpec } from "@/lib/owner-auth/sign-context"
import { buildImPolicyControlSpec, buildImPolicyUpdateSpec, isToggleOnlyImPatch } from "../im-policy-sign"
import { resolveBotForOwnerSign, resolveBotWebhookForOwnerSign } from "../resolve-bot-sign-meta"
import { useCommunityCommandMutation } from "../use-community-command-mutation"
import { useCommunityMutationOrigin } from "../community-origin"
import { webSdk } from "@/lib/alook-sdk"

const BotTriggerDecisionResponseSchema = z.object({
  botTrigger: BotTriggerRequestPayloadSchema,
  webhook: BotWebhookSummarySchema.optional(),
  webhookUrl: z.string().optional(),
  signingSecret: z.string().nullable().optional(),
  pairingCode: z.string().nullable().optional(),
  pairingExpiresAt: z.string().nullable().optional(),
  deleted: z.boolean().optional(),
  added: z.boolean().optional(),
})

export type BotTriggerDecisionResponse = z.infer<typeof BotTriggerDecisionResponseSchema>

export type BotTriggerDecisionMutationInput = BotTriggerDecisionInput & {
  requestId: string
  messageId: string
  triggerRequest?: BotTriggerRequestPayload
}

function buildTriggerDecisionSignSpec(
  decision: BotTriggerDecisionInput["decision"],
  req: BotTriggerRequestPayload | undefined,
  machineId: string | undefined,
  existing?: BotWebhookSummary,
): OwnerSignSpec | null {
  if (decision !== "approve" || !req || !machineId || (req.provider !== "wechat" && req.provider !== "gmail")) {
    return null
  }
  if (req.action === "delete") {
    return buildImPolicyControlSpec({
      botId: req.requesterId, triggerId: req.targetTriggerId ?? undefined,
      machineId, provider: req.provider, action: "delete",
    })
  }
  if (req.action === "allow_sender" && req.allowSender?.senderId) {
    return buildImPolicyControlSpec({
      botId: req.requesterId, triggerId: req.targetTriggerId ?? undefined,
      machineId, provider: req.provider, action: "allow_sender", senderId: req.allowSender.senderId,
    })
  }
  if (req.action === "update") {
    return buildImPolicyUpdateSpec({
      botId: req.requesterId, triggerId: req.targetTriggerId ?? undefined,
      machineId, provider: req.provider, existing, patch: (req.update as Record<string, unknown> | undefined) ?? {},
    })
  }
  return buildImPolicyControlSpec({
    botId: req.requesterId, triggerId: req.targetTriggerId ?? undefined,
    machineId, provider: req.provider, action: "upsert",
    fields: (req.create as Record<string, unknown> | undefined) ?? {},
  })
}

export function useBotTriggerDecision() {
  const origin = useCommunityMutationOrigin()
  const client = useQueryClient()
  return useCommunityCommandMutation<
    BotTriggerDecisionResponse,
    Error,
    BotTriggerDecisionMutationInput
  >(origin, {
    mutationKey: ["community", "bot-trigger", "decision"],
    retry: false,
    mutationFn: async ({
      requestId,
      messageId,
      decision,
      triggerRequest,
      signingSecret,
      botToken,
      feishuAppId,
      feishuAppSecret,
      feishuVerificationToken,
      feishuEncryptKey,
      original,
    }) => {
      const payload = BotTriggerDecisionSchema.parse({
        decision,
        ...(signingSecret !== undefined ? { signingSecret } : {}),
        ...(botToken !== undefined ? { botToken } : {}),
        ...(feishuAppId !== undefined ? { feishuAppId } : {}),
        ...(feishuAppSecret !== undefined ? { feishuAppSecret } : {}),
        ...(feishuVerificationToken !== undefined ? { feishuVerificationToken } : {}),
        ...(feishuEncryptKey !== undefined ? { feishuEncryptKey } : {}),
      })
      let existingTrigger: BotWebhookSummary | undefined
      const needsSign = decision === "approve"
        && triggerRequest
        && (triggerRequest.provider === "wechat" || triggerRequest.provider === "gmail")
      const triggerMachineId = needsSign
        ? (await resolveBotForOwnerSign(client, triggerRequest.requesterId))?.machineId
        : undefined
      origin.assert(original)
      if (needsSign && triggerMachineId && triggerRequest.action === "update" && triggerRequest.targetTriggerId) {
        const isToggleOnly = isToggleOnlyImPatch(triggerRequest.update as Record<string, unknown> | undefined)
        if (!isToggleOnly) {
          existingTrigger = await resolveBotWebhookForOwnerSign(
            client,
            triggerRequest.requesterId,
            triggerRequest.targetTriggerId,
            () => origin.runWith(original, (options) => webSdk.bots.listWebhooks(triggerRequest.requesterId, options)),
          )
          origin.assert(original)
          if (!existingTrigger && isOwnerSigningActive()) {
            throw new Error("Could not load the current trigger settings before signing. Reload and try again.")
          }
        }
      }
      const spec = buildTriggerDecisionSignSpec(decision, triggerRequest, triggerMachineId, existingTrigger)
      const raw = await origin.runWith(
        original,
        (options) => webSdk.bots.decideTriggerRequest(requestId, payload, withOwnerSign(options, spec)),
      )
      const parsed = BotTriggerDecisionResponseSchema.parse(raw)
      if (parsed.botTrigger.requestId !== requestId) {
        throw new Error("The request changed. Reload this conversation before trying again.")
      }
      origin.assert(original)
      const v26Trigger = V26BotTriggerRequestPayloadSchema.safeParse(parsed.botTrigger)
      await completeCommunityPublication(client, () =>
        publishCommunityMessageFields(
          client,
          messageId,
          v26Trigger.success
            ? { botTrigger: v26Trigger.data }
            : { embeds: [{ kind: "bot_trigger_request", payload: parsed.botTrigger }] },
          { token: original },
        ),
      )
      return parsed
    },
    onSuccess: ({ botTrigger }) => {
      if (botTrigger.status === "approved") {
        void client
          .invalidateQueries({
            queryKey: communityKeys.botWebhooks(botTrigger.requesterId),
            exact: true,
          })
          .catch(() => undefined)
      }
    },
  })
}

function useBotWebhookPatchMutation<TInput extends { triggerId: string }>(
  botId: string,
  action: string,
  buildBody: (input: TInput) => Record<string, unknown>,
) {
  const origin = useCommunityMutationOrigin()
  const client = useQueryClient()
  return useCommunityCommandMutation<BotWebhookUpdateResponse, Error, TInput>(origin, {
    mutationKey: ["community", "bot-trigger", action, botId],
    retry: false,
    mutationFn: async ({ original, ...input }) => {
      const typedInput = input as unknown as TInput
      const raw = await origin.runWith(
        original,
        (options) => webSdk.bots.updateWebhook(botId, typedInput.triggerId, buildBody(typedInput), options),
      )
      const updated = BotWebhookUpdateResponseSchema.parse(raw)
      origin.assert(original)
      return updated
    },
    onSuccess: (updated) => {
      const queryKey = communityKeys.botWebhooks(botId)
      client.setQueryData<{ webhooks: BotWebhookSummary[] }>(queryKey, (current) => {
        if (!current) return undefined
        return {
          webhooks: current.webhooks.map((item) =>
            item.id === updated.webhook.id ? updated.webhook : item,
          ),
        }
      })
      void client.invalidateQueries({ queryKey, exact: true }).catch(() => undefined)
    },
  })
}

export function useBotTriggerSaveExternalSecret(botId: string) {
  return useBotWebhookPatchMutation<{ triggerId: string; signingSecret: string }>(
    botId,
    "save-external-secret",
    ({ signingSecret }) => ({ signingSecret }),
  )
}

export function useBotTriggerRefreshPairingCode(botId: string) {
  return useBotWebhookPatchMutation<{ triggerId: string }>(
    botId,
    "refresh-pairing",
    () => ({ regeneratePairingCode: true }),
  )
}

export function useBotTriggerStartImQr(botId: string) {
  const origin = useCommunityMutationOrigin()
  const client = useQueryClient()
  return useCommunityCommandMutation<
    BotImQrStartResponse,
    Error,
    { triggerId: string }
  >(origin, {
    mutationKey: ["community", "bot-trigger", "start-im-qr", botId],
    retry: false,
    mutationFn: async ({ triggerId, original }) => {
      const machineId = (await resolveBotForOwnerSign(client, botId))?.machineId
      origin.assert(original)
      const spec: OwnerSignSpec | null = machineId
        ? {
          kind: "control", scope: "im:qr_start", machineId,
          payload: { type: "im:qr_start", botId, triggerId, provider: "wechat" },
        }
        : null
      const raw = await origin.runWith(
        original,
        (options) => webSdk.bots.startImQr(botId, triggerId, withOwnerSign(options, spec)),
      )
      const started = BotImQrStartResponseSchema.parse(raw)
      origin.assert(original)
      return started
    },
    onMutate: ({ triggerId }) => {
      void client.cancelQueries({
        queryKey: communityKeys.botImQrStatus(botId, triggerId),
        exact: true,
      })
    },
    onSuccess: async (started, { triggerId }) => {
      const qrKey = communityKeys.botImQrStatus(botId, triggerId)
      await client.cancelQueries({ queryKey: qrKey, exact: true })
      client.setQueryData<BotImQrStatusResponse>(qrKey, (current) => ({
        triggerId,
        connectionStatus: current?.connectionStatus ?? "scan_required",
        qrStatus: started.status,
        sessionId: started.sessionId,
        qrUrl: started.qrUrl,
        expiresAt: started.expiresAt,
        botAccountLabel: current?.botAccountLabel ?? null,
        error: null,
      }))
    },
  })
}

export function useBotTriggerConnectEmail(botId: string) {
  const origin = useCommunityMutationOrigin()
  const client = useQueryClient()
  return useCommunityCommandMutation<
    EmailConnectResult,
    Error,
    { triggerId: string } & EmailConnectRequest
  >(origin, {
    mutationKey: ["community", "bot-trigger", "connect-email", botId],
    retry: false,
    mutationFn: async ({ triggerId, accountEmail, appPassword, original }) => {
      const machineId = (await resolveBotForOwnerSign(client, botId))?.machineId
      origin.assert(original)
      const spec: OwnerSignSpec | null = machineId
        ? {
          kind: "control", scope: "email:connect", machineId,
          payload: {
            type: "email:connect", botId, triggerId, provider: "gmail",
            accountEmail: accountEmail.trim().toLowerCase(),
          },
        }
        : null
      const raw = await origin.runWith(
        original,
        (options) => webSdk.bots.connectEmailTrigger(
          botId, triggerId, { accountEmail, appPassword }, withOwnerSign(options, spec),
        ),
      )
      const result = EmailConnectResultSchema.parse(raw)
      origin.assert(original)
      return result
    },
    onSuccess: () => {
      void client
        .invalidateQueries({ queryKey: communityKeys.botWebhooks(botId), exact: true })
        .catch(() => undefined)
    },
  })
}

const EmailSendApprovalDecideResponseSchema = z.object({
  ok: z.literal(true),
  status: z.enum(["approved", "rejected"]),
  messageId: z.string().optional(),
  threadId: z.string().optional(),
})

export type EmailSendApprovalDecideResponse = z.infer<typeof EmailSendApprovalDecideResponseSchema>

export function useEmailSendApprovalDecision(botId: string) {
  const origin = useCommunityMutationOrigin()
  const client = useQueryClient()
  return useCommunityCommandMutation<
    EmailSendApprovalDecideResponse,
    Error,
    { embed: EmailSendApprovalEmbed; messageId: string; decision: "approve" | "reject" }
  >(origin, {
    mutationKey: ["community", "email-send-approval", "decide", botId],
    retry: false,
    mutationFn: async ({ embed, messageId, decision, original }) => {
      const payload = EmailSendApprovalDecideRequestSchema.parse({
        decision,
        digest: embed.digest,
        messageId,
      })
      const machineId = (await resolveBotForOwnerSign(client, botId))?.machineId
      origin.assert(original)
      const spec: OwnerSignSpec | null = machineId
        ? {
          kind: "control", scope: "email:approve_send", machineId,
          payload: {
            type: "email:approve_send", botId, approvalId: embed.approvalId, decision,
            digest: embed.digest.trim().toLowerCase(),
          },
        }
        : null
      let raw: unknown
      try {
        raw = await origin.runWith(
          original,
          (options) => webSdk.bots.decideEmailApproval(botId, embed.approvalId, payload, withOwnerSign(options, spec)),
        )
      } catch (err) {
        if (err instanceof ApiError && err.status === 410) {
          try {
            origin.assert(original)
            await completeCommunityPublication(client, () =>
              publishCommunityMessageFields(
                client,
                messageId,
                { embeds: [{ ...embed, status: "expired" }] },
                { token: original },
              ),
            )
          } catch {
            // Origin invalidated; skip local write.
          }
        } else if (err instanceof ApiError && err.status === 409) {
          void client
            .invalidateQueries({
              predicate: (q) =>
                q.queryKey[0] === communityKeys.all[0] &&
                q.queryKey[1] === "channel" &&
                q.queryKey[3] === "messages",
            })
            .catch(() => undefined)
        }
        throw err
      }
      const parsed = EmailSendApprovalDecideResponseSchema.parse(raw)
      origin.assert(original)
      await completeCommunityPublication(client, () =>
        publishCommunityMessageFields(
          client,
          messageId,
          {
            embeds: [
              {
                ...embed,
                status: parsed.status,
                decidedAt: new Date().toISOString(),
                sentMessageId: parsed.messageId ?? null,
              },
            ],
          },
          { token: original },
        ),
      )
      return parsed
    },
  })
}
