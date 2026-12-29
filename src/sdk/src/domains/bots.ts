import type {
  BotCreationPayload,
  BotTriggerDecisionInput,
  BotWebhookCreateInput,
  EmailConnectRequest,
  LocalTriggerOperation,
  LocalTriggersResponse,
  PiiOperation,
} from "@alook/shared"
import type { CommunityBotCreateRequest, CommunityBotPatchRequest } from "@alook/shared/schemas"
import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BASE = "/api/community/bots"
const bot = (id: string) => `${BASE}/${enc(id)}`
const hooks = (id: string) => `${bot(id)}/webhooks`

type BotScope = { kind: "server" | "channel"; id: string }
type AuditQuery = {
  limit?: number
  kind?: "text" | "wake_trigger"
  beforeCreatedAt?: string
  beforeId?: string
}
type EmailApprovalInput = {
  decision: "approve" | "reject"
  digest: string
  messageId?: string
}

export function createBotsDomain(t: AlookTransport) {
  return {
    list: <T = unknown>(opts?: Opts) => t.get<T>(BASE, opts),
    getUsage: <T = unknown>(opts?: Opts) => t.get<T>(`${BASE}/usage`, opts),
    create: <T = unknown>(input: CommunityBotCreateRequest, opts?: Opts) => t.post<T>(BASE, input, opts),
    update: <T = unknown>(id: string, input: CommunityBotPatchRequest, opts?: Opts) =>
      t.patch<T>(bot(id), input, opts),
    setActive: <T = unknown>(id: string, active: boolean, opts?: Opts) =>
      t.patch<T>(`${bot(id)}/active`, { active }, opts),
    delete: (id: string, opts?: Opts) => t.delete<void>(bot(id), opts),
    resetSession: (id: string, opts?: Opts) => t.post<{ ok: true }>(`${bot(id)}/reset-session`, undefined, opts),
    uploadAvatar: (id: string, body: FormData, opts?: Opts) =>
      t.post<{ url: string; avatarVersion: number }>(`${bot(id)}/avatar`, body, opts),
    listTasks: <T = unknown>(opts?: Opts) => t.get<T>(`${BASE}/tasks`, opts),
    getTaskDetail: <T = unknown>(messageId: string, params?: { before?: string | null }, opts?: Opts) => {
      const extra = params?.before ? { query: { before: params.before } } : {}
      return t.get<T>(`${BASE}/tasks/${enc(messageId)}`, { ...opts, ...extra })
    },
    getAuditLog: <T = unknown>(id: string, params?: AuditQuery, opts?: Opts) =>
      t.get<T>(`${bot(id)}/audit-log`, { ...opts, ...(params ? { query: params } : {}) }),
    getMarks: <T = unknown>(id: string, opts?: Opts) => t.get<T>(`${bot(id)}/marks`, opts),
    getNotificationSetting: <T = unknown>(id: string, scope: BotScope, opts?: Opts) =>
      t.get<T>(`${bot(id)}/notifications/${scope.kind}/${enc(scope.id)}`, opts),
    setNotificationSetting: (id: string, scope: BotScope, level: string | null, opts?: Opts) => {
      const path = `${bot(id)}/notifications/${scope.kind}/${enc(scope.id)}`
      return level === null ? t.delete<void>(path, opts) : t.put<void>(path, { level }, opts)
    },
    listWebhooks: <T = unknown>(id: string, opts?: Opts) => t.get<T>(hooks(id), opts),
    createWebhook: <T = unknown>(id: string, input: BotWebhookCreateInput, opts?: Opts) =>
      t.post<T>(hooks(id), input, opts),
    updateWebhook: <T = unknown>(id: string, webhookId: string, input: Record<string, unknown>, opts?: Opts) =>
      t.patch<T>(`${hooks(id)}/${enc(webhookId)}`, input, opts),
    deleteWebhook: (id: string, webhookId: string, opts?: Opts) =>
      t.delete<void>(`${hooks(id)}/${enc(webhookId)}`, opts),
    testWebhook: <T = unknown>(id: string, webhookId: string, opts?: Opts) =>
      t.post<T>(`${hooks(id)}/${enc(webhookId)}/test`, undefined, opts),
    listWebhookDeliveries: <T = unknown>(id: string, webhookId: string, opts?: Opts) =>
      t.get<T>(`${hooks(id)}/${enc(webhookId)}/deliveries`, opts),
    allowWebhookSender: <T = unknown>(id: string, webhookId: string, senderId: string, opts?: Opts) =>
      t.post<T>(`${hooks(id)}/${enc(webhookId)}/allow-sender`, { senderId }, opts),
    startImQr: <T = unknown>(id: string, triggerId: string, opts?: Opts) =>
      t.post<T>(`${hooks(id)}/${enc(triggerId)}/im-qr`, undefined, opts),
    getImQrStatus: <T = unknown>(id: string, triggerId: string, opts?: Opts) =>
      t.get<T>(`${hooks(id)}/${enc(triggerId)}/im-qr`, opts),
    connectEmailTrigger: <T = unknown>(id: string, triggerId: string, input: EmailConnectRequest, opts?: Opts) =>
      t.post<T>(`${bot(id)}/triggers/${enc(triggerId)}/email/connect`, input, opts),
    decideTriggerRequest: <T = unknown>(requestId: string, payload: BotTriggerDecisionInput, opts?: Opts) =>
      t.patch<T>(`${BASE}/trigger-requests/${enc(requestId)}`, payload, opts),
    decideEmailApproval: <T = unknown>(id: string, approvalId: string, payload: EmailApprovalInput, opts?: Opts) =>
      t.post<T>(`${bot(id)}/email-approvals/${enc(approvalId)}/decide`, payload, opts),
    decideCreationRequest: <T = { botCreation: BotCreationPayload }>(
      requestId: string,
      decision: "approve" | "decline",
      opts?: Opts,
    ) => t.patch<T>(`${BASE}/creation-requests/${enc(requestId)}`, { decision }, opts),
    createDiagnosticsReport: <T = unknown>(id: string, clientNonce: string, opts?: Opts) =>
      t.post<T>(`${bot(id)}/diagnostics`, { clientNonce }, opts),
    getDiagnosticsReport: <T = unknown>(reportId: string, opts?: Opts) =>
      t.get<T>(`/api/community/diagnostics/${enc(reportId)}`, opts),
    runPiiOperation: (id: string, requestId: string, operation: PiiOperation, opts?: Opts) =>
      t.post<unknown>(`${bot(id)}/pii`, { requestId, operation }, opts),
    runLocalTriggersOperation: (id: string, operation: LocalTriggerOperation, opts?: Opts) =>
      t.post<LocalTriggersResponse>(`${bot(id)}/local-triggers`, { operation }, {
        timeoutMs: 20_000,
        ...opts,
      }),
  }
}

export type AlookBotsDomain = ReturnType<typeof createBotsDomain>
