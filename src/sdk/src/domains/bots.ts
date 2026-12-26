import type {
  BotCreationPayload, BotTriggerDecisionInput, BotWebhookCreateInput, EmailConnectRequest, PiiOperation, ReasoningEffort,
} from "@alook/shared"
import type { AlookRequestOptions, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BASE = "/api/community/bots"
const bot = (id: string) => `${BASE}/${enc(id)}`
const hooks = (id: string) => `${bot(id)}/webhooks`

type CreateBotInput = {
  name: string; description?: string; machineId: string; runtime: string; image?: string
  model?: string | null; reasoningEffort?: ReasoningEffort | null; allowRemoteMachines?: boolean; greet?: boolean
}
type UpdateBotInput = {
  name?: string; description?: string; image?: string | null; model?: string | null
  runtime?: string; reasoningEffort?: ReasoningEffort | null; allowRemoteMachines?: boolean
}
type BotScope = { kind: "server" | "channel"; id: string }

export function createBotsDomain(t: AlookTransport) {
  return {
    list: <T = unknown>(opts?: AlookRequestOptions) => t.get<T>(BASE, opts),
    getUsage: <T = unknown>(opts?: AlookRequestOptions) => t.get<T>(`${BASE}/usage`, opts),
    create: <T = unknown>(input: CreateBotInput, opts?: AlookRequestOptions) => t.post<T>(BASE, input, opts),
    update: <T = unknown>(botId: string, input: UpdateBotInput, opts?: AlookRequestOptions) => t.patch<T>(bot(botId), input, opts),
    setActive: <T = unknown>(botId: string, active: boolean, opts?: AlookRequestOptions) =>
      t.patch<T>(`${bot(botId)}/active`, { active }, opts),
    delete: (botId: string, opts?: AlookRequestOptions) => t.delete<void>(bot(botId), opts),
    resetSession: (botId: string, opts?: AlookRequestOptions) => t.post<{ ok: true }>(`${bot(botId)}/reset-session`, undefined, opts),
    uploadAvatar: (botId: string, body: FormData, opts?: AlookRequestOptions) =>
      t.post<{ url: string; avatarVersion: number }>(`${bot(botId)}/avatar`, body, opts),
    listTasks: <T = unknown>(opts?: AlookRequestOptions) => t.get<T>(`${BASE}/tasks`, opts),
    getTaskDetail: <T = unknown>(messageId: string, params?: { before?: string | null }, opts?: AlookRequestOptions) =>
      t.get<T>(`${BASE}/tasks/${enc(messageId)}`, { ...opts, ...(params?.before ? { query: { before: params.before } } : {}) }),
    getAuditLog: <T = unknown>(
      botId: string,
      params?: { limit?: number; kind?: "text" | "wake_trigger"; beforeCreatedAt?: string; beforeId?: string },
      opts?: AlookRequestOptions,
    ) => t.get<T>(`${bot(botId)}/audit-log`, { ...opts, ...(params ? { query: params } : {}) }),
    getMarks: <T = unknown>(botId: string, opts?: AlookRequestOptions) => t.get<T>(`${bot(botId)}/marks`, opts),
    getNotificationSetting: <T = unknown>(botId: string, scope: BotScope, opts?: AlookRequestOptions) =>
      t.get<T>(`${bot(botId)}/notifications/${scope.kind}/${enc(scope.id)}`, opts),
    setNotificationSetting: (botId: string, scope: BotScope, level: string | null, opts?: AlookRequestOptions) => {
      const path = `${bot(botId)}/notifications/${scope.kind}/${enc(scope.id)}`
      return level === null ? t.delete<void>(path, opts) : t.put<void>(path, { level }, opts)
    },
    listWebhooks: <T = unknown>(botId: string, opts?: AlookRequestOptions) => t.get<T>(hooks(botId), opts),
    createWebhook: <T = unknown>(botId: string, input: BotWebhookCreateInput, opts?: AlookRequestOptions) =>
      t.post<T>(hooks(botId), input, opts),
    updateWebhook: <T = unknown>(botId: string, webhookId: string, input: Record<string, unknown>, opts?: AlookRequestOptions) =>
      t.patch<T>(`${hooks(botId)}/${enc(webhookId)}`, input, opts),
    deleteWebhook: (botId: string, webhookId: string, opts?: AlookRequestOptions) =>
      t.delete<void>(`${hooks(botId)}/${enc(webhookId)}`, opts),
    testWebhook: <T = unknown>(botId: string, webhookId: string, opts?: AlookRequestOptions) =>
      t.post<T>(`${hooks(botId)}/${enc(webhookId)}/test`, undefined, opts),
    listWebhookDeliveries: <T = unknown>(botId: string, webhookId: string, opts?: AlookRequestOptions) =>
      t.get<T>(`${hooks(botId)}/${enc(webhookId)}/deliveries`, opts),
    allowWebhookSender: <T = unknown>(botId: string, webhookId: string, senderId: string, opts?: AlookRequestOptions) =>
      t.post<T>(`${hooks(botId)}/${enc(webhookId)}/allow-sender`, { senderId }, opts),
    startImQr: <T = unknown>(botId: string, triggerId: string, opts?: AlookRequestOptions) =>
      t.post<T>(`${hooks(botId)}/${enc(triggerId)}/im-qr`, undefined, opts),
    getImQrStatus: <T = unknown>(botId: string, triggerId: string, opts?: AlookRequestOptions) =>
      t.get<T>(`${hooks(botId)}/${enc(triggerId)}/im-qr`, opts),
    connectEmailTrigger: <T = unknown>(botId: string, triggerId: string, input: EmailConnectRequest, opts?: AlookRequestOptions) =>
      t.post<T>(`${bot(botId)}/triggers/${enc(triggerId)}/email/connect`, input, opts),
    decideTriggerRequest: <T = unknown>(requestId: string, payload: BotTriggerDecisionInput, opts?: AlookRequestOptions) =>
      t.patch<T>(`${BASE}/trigger-requests/${enc(requestId)}`, payload, opts),
    decideEmailApproval: <T = unknown>(
      botId: string,
      approvalId: string,
      payload: { decision: "approve" | "reject"; digest: string; messageId?: string },
      opts?: AlookRequestOptions,
    ) => t.post<T>(`${bot(botId)}/email-approvals/${enc(approvalId)}/decide`, payload, opts),
    decideCreationRequest: <T = { botCreation: BotCreationPayload }>(
      requestId: string, decision: "approve" | "decline", opts?: AlookRequestOptions,
    ) => t.patch<T>(`${BASE}/creation-requests/${enc(requestId)}`, { decision }, opts),
    createDiagnosticsReport: <T = unknown>(botId: string, clientNonce: string, opts?: AlookRequestOptions) =>
      t.post<T>(`${bot(botId)}/diagnostics`, { clientNonce }, opts),
    getDiagnosticsReport: <T = unknown>(reportId: string, opts?: AlookRequestOptions) =>
      t.get<T>(`/api/community/diagnostics/${enc(reportId)}`, opts),
    runPiiOperation: (botId: string, requestId: string, operation: PiiOperation, opts?: AlookRequestOptions) =>
      t.post<unknown>(`${bot(botId)}/pii`, { requestId, operation }, opts),
  }
}

export type AlookBotsDomain = ReturnType<typeof createBotsDomain>
