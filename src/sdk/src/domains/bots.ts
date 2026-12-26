import type {
  BotCreationPayload,
  BotTriggerDecisionInput,
  BotWebhookCreateInput,
  EmailConnectRequest,
  PiiOperation,
  ReasoningEffort,
} from "@alook/shared"
import type { AlookRequestOptions, AlookTransport } from "../transport"

export type AlookCreateBotInput = {
  name: string
  description?: string
  machineId: string
  runtime: string
  image?: string
  model?: string | null
  reasoningEffort?: ReasoningEffort | null
  allowRemoteMachines?: boolean
  greet?: boolean
}

export type AlookUpdateBotInput = {
  name?: string
  description?: string
  image?: string | null
  model?: string | null
  runtime?: string
  reasoningEffort?: ReasoningEffort | null
  allowRemoteMachines?: boolean
}

export type AlookBotAuditLogQuery = {
  limit?: number
  kind?: "text" | "wake_trigger"
  beforeCreatedAt?: string
  beforeId?: string
}

function webhooksBase(botId: string): string {
  return `/api/community/bots/${encodeURIComponent(botId)}/webhooks`
}

export function createBotsDomain(transport: AlookTransport) {
  return {
    list: <T = unknown>(options?: AlookRequestOptions) =>
      transport.get<T>("/api/community/bots", options),

    getUsage: <T = unknown>(options?: AlookRequestOptions) =>
      transport.get<T>("/api/community/bots/usage", options),

    create: <T = unknown>(input: AlookCreateBotInput, options?: AlookRequestOptions) =>
      transport.post<T>("/api/community/bots", input, options),

    update: <T = unknown>(botId: string, input: AlookUpdateBotInput, options?: AlookRequestOptions) =>
      transport.patch<T>(`/api/community/bots/${encodeURIComponent(botId)}`, input, options),

    setActive: <T = unknown>(botId: string, active: boolean, options?: AlookRequestOptions) =>
      transport.patch<T>(`/api/community/bots/${encodeURIComponent(botId)}/active`, { active }, options),

    delete: (botId: string, options?: AlookRequestOptions) =>
      transport.delete<void>(`/api/community/bots/${encodeURIComponent(botId)}`, options),

    resetSession: (botId: string, options?: AlookRequestOptions) =>
      transport.post<{ ok: true }>(`/api/community/bots/${encodeURIComponent(botId)}/reset-session`, undefined, options),

    uploadAvatar: (botId: string, body: FormData, options?: AlookRequestOptions) =>
      transport.post<{ url: string; avatarVersion: number }>(
        `/api/community/bots/${encodeURIComponent(botId)}/avatar`,
        body,
        options,
      ),

    listTasks: <T = unknown>(options?: AlookRequestOptions) =>
      transport.get<T>("/api/community/bots/tasks", options),

    getTaskDetail: <T = unknown>(
      messageId: string,
      params?: { before?: string | null },
      options?: AlookRequestOptions,
    ) =>
      transport.get<T>(`/api/community/bots/tasks/${encodeURIComponent(messageId)}`, {
        ...options,
        ...(params?.before ? { query: { before: params.before } } : {}),
      }),

    getAuditLog: <T = unknown>(
      botId: string,
      params?: AlookBotAuditLogQuery,
      options?: AlookRequestOptions,
    ) =>
      transport.get<T>(`/api/community/bots/${encodeURIComponent(botId)}/audit-log`, {
        ...options,
        ...(params ? { query: params } : {}),
      }),

    getMarks: <T = unknown>(botId: string, options?: AlookRequestOptions) =>
      transport.get<T>(`/api/community/bots/${encodeURIComponent(botId)}/marks`, options),

    getNotificationSetting: <T = unknown>(
      botId: string,
      scope: { kind: "server" | "channel"; id: string },
      options?: AlookRequestOptions,
    ) =>
      transport.get<T>(
        `/api/community/bots/${encodeURIComponent(botId)}/notifications/${scope.kind}/${encodeURIComponent(scope.id)}`,
        options,
      ),

    setNotificationSetting: (
      botId: string,
      scope: { kind: "server" | "channel"; id: string },
      level: string | null,
      options?: AlookRequestOptions,
    ) => {
      const path = `/api/community/bots/${encodeURIComponent(botId)}/notifications/${scope.kind}/${encodeURIComponent(scope.id)}`
      return level === null
        ? transport.delete<void>(path, options)
        : transport.put<void>(path, { level }, options)
    },

    listWebhooks: <T = unknown>(botId: string, options?: AlookRequestOptions) =>
      transport.get<T>(webhooksBase(botId), options),

    createWebhook: <T = unknown>(botId: string, input: BotWebhookCreateInput, options?: AlookRequestOptions) =>
      transport.post<T>(webhooksBase(botId), input, options),

    updateWebhook: <T = unknown>(
      botId: string,
      webhookId: string,
      input: Record<string, unknown>,
      options?: AlookRequestOptions,
    ) =>
      transport.patch<T>(`${webhooksBase(botId)}/${encodeURIComponent(webhookId)}`, input, options),

    deleteWebhook: (botId: string, webhookId: string, options?: AlookRequestOptions) =>
      transport.delete<void>(`${webhooksBase(botId)}/${encodeURIComponent(webhookId)}`, options),

    testWebhook: <T = unknown>(botId: string, webhookId: string, options?: AlookRequestOptions) =>
      transport.post<T>(`${webhooksBase(botId)}/${encodeURIComponent(webhookId)}/test`, undefined, options),

    listWebhookDeliveries: <T = unknown>(botId: string, webhookId: string, options?: AlookRequestOptions) =>
      transport.get<T>(`${webhooksBase(botId)}/${encodeURIComponent(webhookId)}/deliveries`, options),

    allowWebhookSender: <T = unknown>(
      botId: string,
      webhookId: string,
      senderId: string,
      options?: AlookRequestOptions,
    ) =>
      transport.post<T>(
        `${webhooksBase(botId)}/${encodeURIComponent(webhookId)}/allow-sender`,
        { senderId },
        options,
      ),

    startImQr: <T = unknown>(botId: string, triggerId: string, options?: AlookRequestOptions) =>
      transport.post<T>(`${webhooksBase(botId)}/${encodeURIComponent(triggerId)}/im-qr`, undefined, options),

    getImQrStatus: <T = unknown>(botId: string, triggerId: string, options?: AlookRequestOptions) =>
      transport.get<T>(`${webhooksBase(botId)}/${encodeURIComponent(triggerId)}/im-qr`, options),

    connectEmailTrigger: <T = unknown>(
      botId: string,
      triggerId: string,
      input: EmailConnectRequest,
      options?: AlookRequestOptions,
    ) =>
      transport.post<T>(
        `/api/community/bots/${encodeURIComponent(botId)}/triggers/${encodeURIComponent(triggerId)}/email/connect`,
        input,
        options,
      ),

    decideTriggerRequest: <T = unknown>(
      requestId: string,
      payload: BotTriggerDecisionInput,
      options?: AlookRequestOptions,
    ) =>
      transport.patch<T>(
        `/api/community/bots/trigger-requests/${encodeURIComponent(requestId)}`,
        payload,
        options,
      ),

    decideEmailApproval: <T = unknown>(
      botId: string,
      approvalId: string,
      payload: { decision: "approve" | "reject"; digest: string; messageId?: string },
      options?: AlookRequestOptions,
    ) =>
      transport.post<T>(
        `/api/community/bots/${encodeURIComponent(botId)}/email-approvals/${encodeURIComponent(approvalId)}/decide`,
        payload,
        options,
      ),

    decideCreationRequest: <T = { botCreation: BotCreationPayload }>(
      requestId: string,
      decision: "approve" | "decline",
      options?: AlookRequestOptions,
    ) =>
      transport.patch<T>(
        `/api/community/bots/creation-requests/${encodeURIComponent(requestId)}`,
        { decision },
        options,
      ),

    createDiagnosticsReport: <T = unknown>(
      botId: string,
      clientNonce: string,
      options?: AlookRequestOptions,
    ) =>
      transport.post<T>(
        `/api/community/bots/${encodeURIComponent(botId)}/diagnostics`,
        { clientNonce },
        options,
      ),

    getDiagnosticsReport: <T = unknown>(reportId: string, options?: AlookRequestOptions) =>
      transport.get<T>(`/api/community/diagnostics/${encodeURIComponent(reportId)}`, options),

    /** Cookie-session-only (`requireCookieHumanAuth`). Dispatches async PII RPC (202). */
    runPiiOperation: (
      botId: string,
      requestId: string,
      operation: PiiOperation,
      options?: AlookRequestOptions,
    ) =>
      transport.post<unknown>(
        `/api/community/bots/${encodeURIComponent(botId)}/pii`,
        { requestId, operation },
        options,
      ),
  }
}

export type AlookBotsDomain = ReturnType<typeof createBotsDomain>
