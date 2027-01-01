"use client"

import { useQueryClient, type QueryClient } from "@tanstack/react-query"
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
import type { ApiRequestOptions } from "@/lib/api/client"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { withOwnerSign, type OwnerSignSpec } from "@/lib/owner-auth/egress-stub"
import {
  asImProvider,
  buildEmailConnectSignSpec,
  buildImPolicyControlSpec,
  buildImPolicyUpdateSpec,
  buildImQrSignSpec,
  isToggleOnlyImPatch,
} from "../im-policy-sign"
import { resolveBotForOwnerSign, resolveBotWebhookForOwnerSign } from "../resolve-bot-sign-meta"
import { useCommunityCommandMutation } from "../use-community-command-mutation"
import { useCommunityMutationOrigin } from "../community-origin"
import { webSdk } from "@/lib/alook-sdk"
import { useOwnerApprovalDecision } from "./owner-approval"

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

type MutationOrigin = ReturnType<typeof useCommunityMutationOrigin>
type OriginToken = ReturnType<MutationOrigin["begin"]>["token"]

function buildTriggerDecisionSignSpec(
  decision: BotTriggerDecisionInput["decision"],
  req: BotTriggerRequestPayload | undefined,
  machineId: string | undefined,
  existing?: BotWebhookSummary,
): OwnerSignSpec | null {
  const provider = asImProvider(req?.provider)
  if (decision !== "approve" || !req || !machineId || !provider) return null
  const base = { botId: req.requesterId, triggerId: req.targetTriggerId ?? undefined, machineId, provider }
  if (req.action === "delete") return buildImPolicyControlSpec({ ...base, action: "delete" })
  if (req.action === "allow_sender" && req.allowSender?.senderId) {
    return buildImPolicyControlSpec({ ...base, action: "allow_sender", senderId: req.allowSender.senderId })
  }
  if (req.action === "update") {
    return buildImPolicyUpdateSpec({ ...base, existing, patch: (req.update as Record<string, unknown>) ?? {} })
  }
  return buildImPolicyControlSpec({ ...base, action: "upsert", fields: (req.create as Record<string, unknown>) ?? {} })
}

async function runSignedBotCall<T>(
  ctx: { client: QueryClient; origin: MutationOrigin; original: OriginToken; botId: string },
  buildSpec: (machineId: string | undefined) => OwnerSignSpec | null,
  request: (options: ApiRequestOptions) => Promise<unknown>,
  schema: z.ZodType<T>,
): Promise<T> {
  const machineId = (await resolveBotForOwnerSign(ctx.client, ctx.botId))?.machineId
  ctx.origin.assert(ctx.original)
  const spec = buildSpec(machineId)
  const raw = await ctx.origin.runWith(ctx.original, (options) => request(withOwnerSign(options, spec)))
  const parsed = schema.parse(raw)
  ctx.origin.assert(ctx.original)
  return parsed
}

export function useBotTriggerDecision() {
  return useOwnerApprovalDecision<BotTriggerDecisionMutationInput, BotTriggerDecisionResponse>({
    mutationKey: ["community", "bot-trigger", "decision"],
    decide: async (
      { requestId, messageId: _messageId, triggerRequest, original, resources: _resources, ...decisionInput },
      { client, origin },
    ) => {
      const payload = BotTriggerDecisionSchema.parse(decisionInput)
      let existingTrigger: BotWebhookSummary | undefined
      const signReq =
        payload.decision === "approve" && triggerRequest && asImProvider(triggerRequest.provider)
          ? triggerRequest
          : null
      const triggerMachineId = signReq
        ? (await resolveBotForOwnerSign(client, signReq.requesterId))?.machineId
        : undefined
      origin.assert(original)
      if (signReq && triggerMachineId && signReq.action === "update" && signReq.targetTriggerId) {
        if (!isToggleOnlyImPatch(signReq.update as Record<string, unknown> | undefined)) {
          existingTrigger = await resolveBotWebhookForOwnerSign(
            client,
            signReq.requesterId,
            signReq.targetTriggerId,
            () => origin.runWith(
              original,
              (options) => webSdk.bots.listWebhooks(signReq.requesterId, { ...options, query: { emailMeta: "1" } }),
            ),
          )
          origin.assert(original)
        }
      }
      const spec = buildTriggerDecisionSignSpec(payload.decision, triggerRequest, triggerMachineId, existingTrigger)
      const raw = await origin.runWith(original, (options) =>
        webSdk.bots.decideTriggerRequest(requestId, payload, withOwnerSign(options, spec)),
      )
      const response = BotTriggerDecisionResponseSchema.parse(raw)
      const v26Trigger = V26BotTriggerRequestPayloadSchema.safeParse(response.botTrigger)
      return {
        response,
        requestId: response.botTrigger.requestId,
        status: response.botTrigger.status,
        fields: v26Trigger.success
          ? { botTrigger: v26Trigger.data }
          : { embeds: [{ kind: "bot_trigger_request", payload: response.botTrigger }] },
      }
    },
    onApproved: ({ botTrigger }, { client }) => {
      void client
        .invalidateQueries({ queryKey: communityKeys.botWebhooks(botTrigger.requesterId), exact: true })
        .catch(() => undefined)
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
        (options) => webSdk.bots.updateWebhook(
          botId, typedInput.triggerId, buildBody(typedInput), { ...options, query: { emailMeta: "1" } },
        ),
      )
      const updated = BotWebhookUpdateResponseSchema.parse(raw)
      origin.assert(original)
      return updated
    },
    onSuccess: (updated) => {
      const queryKey = communityKeys.botWebhooks(botId)
      client.setQueryData<{ webhooks: BotWebhookSummary[] }>(queryKey, (current) =>
        current
          ? { webhooks: current.webhooks.map((item) => (item.id === updated.webhook.id ? updated.webhook : item)) }
          : undefined,
      )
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
  return useCommunityCommandMutation<BotImQrStartResponse, Error, { triggerId: string }>(origin, {
    mutationKey: ["community", "bot-trigger", "start-im-qr", botId],
    retry: false,
    mutationFn: ({ triggerId, original }) =>
      runSignedBotCall(
        { client, origin, original, botId },
        (machineId) => buildImQrSignSpec(botId, triggerId, machineId),
        (options) => webSdk.bots.startImQr(botId, triggerId, options),
        BotImQrStartResponseSchema,
      ),
    onMutate: ({ triggerId }) => {
      void client.cancelQueries({ queryKey: communityKeys.botImQrStatus(botId, triggerId), exact: true })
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
  return useCommunityCommandMutation<EmailConnectResult, Error, { triggerId: string } & EmailConnectRequest>(origin, {
    mutationKey: ["community", "bot-trigger", "connect-email", botId],
    retry: false,
    mutationFn: ({ triggerId, accountEmail, appPassword, original }) =>
      runSignedBotCall(
        { client, origin, original, botId },
        (machineId) => buildEmailConnectSignSpec(botId, triggerId, machineId, accountEmail),
        (options) => webSdk.bots.connectEmailTrigger(botId, triggerId, { accountEmail, appPassword }, options),
        EmailConnectResultSchema,
      ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: communityKeys.botWebhooks(botId), exact: true }).catch(() => undefined)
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
      const payload = EmailSendApprovalDecideRequestSchema.parse({ decision, digest: embed.digest, messageId })
      const publishEmbed = (next: EmailSendApprovalEmbed) =>
        completeCommunityPublication(client, () =>
          publishCommunityMessageFields(client, messageId, { embeds: [next] }, { token: original }),
        )
      let parsed: EmailSendApprovalDecideResponse
      try {
        parsed = await runSignedBotCall(
          { client, origin, original, botId },
          (machineId) =>
            machineId
              ? {
                  kind: "control",
                  scope: "email:approve_send",
                  machineId,
                  payload: {
                    type: "email:approve_send",
                    botId,
                    approvalId: embed.approvalId,
                    decision,
                    digest: embed.digest.trim().toLowerCase(),
                  },
                }
              : null,
          (options) => webSdk.bots.decideEmailApproval(botId, embed.approvalId, payload, options),
          EmailSendApprovalDecideResponseSchema,
        )
      } catch (err) {
        if (err instanceof ApiError && err.status === 410) {
          try {
            origin.assert(original)
            await publishEmbed({ ...embed, status: "expired" })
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
      await publishEmbed({
        ...embed,
        status: parsed.status,
        decidedAt: new Date().toISOString(),
        sentMessageId: parsed.messageId ?? null,
      })
      return parsed
    },
  })
}
