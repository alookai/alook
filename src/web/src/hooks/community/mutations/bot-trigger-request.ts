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
  type BotWebhookSummary,
  type BotWebhookUpdateResponse,
  type EmailConnectRequest,
  type EmailConnectResult,
  type EmailSendApprovalEmbed,
} from "@alook/shared"
import { completeCommunityPublication, publishCommunityMessageFields } from "@/lib/community-db/sync"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityCommandMutation } from "../use-community-command-mutation"
import { useCommunityMutationOrigin } from "../community-origin"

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
}

function webhooksBasePath(botId: string) {
  return `/api/community/bots/${encodeURIComponent(botId)}/webhooks`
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
      const raw = await origin.request<unknown>(
        original,
        `/api/community/bots/trigger-requests/${encodeURIComponent(requestId)}`,
        {
          method: "PATCH",
          body: JSON.stringify(payload),
        },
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

export function useBotTriggerSaveExternalSecret(botId: string) {
  const origin = useCommunityMutationOrigin()
  const client = useQueryClient()
  return useCommunityCommandMutation<
    BotWebhookUpdateResponse,
    Error,
    { triggerId: string; signingSecret: string }
  >(origin, {
    mutationKey: ["community", "bot-trigger", "save-external-secret", botId],
    retry: false,
    mutationFn: async ({ triggerId, signingSecret, original }) => {
      const raw = await origin.request<unknown>(
        original,
        `${webhooksBasePath(botId)}/${encodeURIComponent(triggerId)}`,
        {
          method: "PATCH",
          body: JSON.stringify({ signingSecret }),
        },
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

export function useBotTriggerRefreshPairingCode(botId: string) {
  const origin = useCommunityMutationOrigin()
  const client = useQueryClient()
  return useCommunityCommandMutation<
    BotWebhookUpdateResponse,
    Error,
    { triggerId: string }
  >(origin, {
    mutationKey: ["community", "bot-trigger", "refresh-pairing", botId],
    retry: false,
    mutationFn: async ({ triggerId, original }) => {
      const raw = await origin.request<unknown>(
        original,
        `${webhooksBasePath(botId)}/${encodeURIComponent(triggerId)}`,
        {
          method: "PATCH",
          body: JSON.stringify({ regeneratePairingCode: true }),
        },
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
      const raw = await origin.request<unknown>(
        original,
        `${webhooksBasePath(botId)}/${encodeURIComponent(triggerId)}/im-qr`,
        { method: "POST" },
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
      const raw = await origin.request<unknown>(
        original,
        `/api/community/bots/${encodeURIComponent(botId)}/triggers/${encodeURIComponent(triggerId)}/email/connect`,
        {
          method: "POST",
          body: JSON.stringify({ accountEmail, appPassword }),
        },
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
      let raw: unknown
      try {
        raw = await origin.request<unknown>(
          original,
          `/api/community/bots/${encodeURIComponent(botId)}/email-approvals/${encodeURIComponent(embed.approvalId)}/decide`,
          {
            method: "POST",
            body: JSON.stringify(payload),
          },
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
