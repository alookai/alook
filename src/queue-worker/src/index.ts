import {
  createLogger,
  guardInternalWorkerHttpRequest,
  isJsonContentType,
  mapWithConcurrency,
  parseQueueTask,
  parseQueueTaskBatch,
  queueTaskIdentity,
  readBoundedJsonRequest,
} from "@alook/shared"
import { recordWorkerAnalyticsEvent, sanitizeAnalyticsSlug } from "@alook/shared/analytics"
import {
  resolveWorkerSecrets,
  SecretResolutionError,
  type WorkerSecretSpec,
} from "@alook/shared/worker-secrets"
import { fetchViaBindingOrDevFallback, withInternalTokenFetcher } from "@alook/shared/ws-do-client"
import { createUnreadWakeBatchContext } from "@alook/shared/wake-dispatch"
import { createDb, queries } from "@alook/shared/db"
import type {
  AlookQueueTask,
  MobileLiveStatusQueueTaskV1,
  MobilePushDismissQueueTaskV1,
  MobilePushQueueTaskV1,
} from "@alook/shared"
import type { Database } from "@alook/shared/db"
import { QUEUE_ANALYTICS_DEFAULTS } from "./analytics"
import { createMobileLiveStatusBatchContext } from "./mobile-live-status"
import { createMobilePushBatchContext } from "./mobile-push"
import { createMobilePushDismissBatchContext } from "./mobile-push-dismiss"
import { executeQueueTask } from "./task-handler"

const log = createLogger({ service: "queue-worker" })
const DEV_HTTP_MAX_ATTEMPTS = 3
const DEV_HTTP_RETRY_DELAYS_MS = [25, 100] as const
const DEV_HTTP_MAX_BODY_BYTES = 512 * 1024
const DEV_HTTP_MAX_BATCH_TASKS = 100
const QUEUE_BATCH_CONCURRENCY = 6
const QUEUE_RETRY_BASE_DELAY_SECONDS = 5
const QUEUE_RETRY_MAX_DELAY_SECONDS = 60

function queueRetryDelaySeconds(attempts?: number): number {
  const attempt = typeof attempts === "number" && Number.isFinite(attempts) && attempts >= 1
    ? Math.floor(attempts)
    : 1
  return Math.min(QUEUE_RETRY_MAX_DELAY_SECONDS, QUEUE_RETRY_BASE_DELAY_SECONDS * (3 ** (attempt - 1)))
}

function isDevHttpEnabled(env: Env): boolean {
  const environment = env.ENVIRONMENT?.trim().toLowerCase()
  if (environment === "production" || environment === "staging") return false
  const nodeEnv = env.NODE_ENV ?? (typeof process !== "undefined" ? process.env?.NODE_ENV : undefined)
  return nodeEnv === "development"
}

function queueSecretSpecsForTasks(tasks: readonly AlookQueueTask[]): WorkerSecretSpec<Env>[] {
  let needsEncryptionKey = false
  let needsMediaSigningSecret = false
  for (const task of tasks) {
    if (
      task.kind === "mobile-push"
      || task.kind === "mobile-push-dismiss"
      || task.kind === "mobile-live-status"
    ) {
      needsEncryptionKey = true
    }
    if (task.kind === "mobile-push") {
      needsMediaSigningSecret = true
    }
  }
  const specs: WorkerSecretSpec<Env>[] = []
  if (needsEncryptionKey) {
    specs.push({ key: "ENCRYPTION_KEY", storeKey: "ENCRYPTION_KEY_STORE" })
  }
  if (needsMediaSigningSecret) {
    specs.push({ key: "MEDIA_SIGNING_SECRET", storeKey: "MEDIA_SIGNING_SECRET_STORE" })
  }
  return specs
}

function taskSurfaceAndActor(task: AlookQueueTask): { surface: string; actorId?: string } {
  const surface = task.kind === "bot-wake"
    ? "bot_wake"
    : task.kind === "mobile-push-dismiss"
      ? "mobile_push_dismiss"
      : task.kind === "mobile-live-status"
        ? "mobile_live_status"
        : "mobile_push"
  const actorId = task.kind === "mobile-push"
    ? task.userId
    : task.kind === "mobile-push-dismiss" || task.kind === "mobile-live-status"
      ? task.viewerUserId
      : undefined
  return { surface, ...(actorId ? { actorId } : {}) }
}

function withDevFallbackFetcher(
  binding: Fetcher | undefined,
  devWsDoUrl: string,
  internalToken?: string,
): Fetcher {
  const target = binding as unknown as { fetch(input: string, init?: RequestInit): Promise<Response> } | undefined
  return {
    fetch(input: RequestInfo | URL, init?: RequestInit) {
      const req = input instanceof Request ? input : new Request(input, init)
      const { pathname, search } = new URL(req.url)
      return fetchViaBindingOrDevFallback(target, devWsDoUrl, `${pathname}${search}`, {
        method: init?.method ?? req.method,
        headers: init?.headers ?? req.headers,
        body: init?.body ?? req.body,
        signal: init?.signal ?? req.signal,
      }, { logPrefix: "queue_wake", log, internalToken })
    },
  } as unknown as Fetcher
}

function withAuthEnv(env: Env): Env {
  const token = env.ALOOK_INTERNAL_TOKEN?.trim()
  const devWsDoUrl = isDevHttpEnabled(env) ? env.DEV_WS_DO_URL?.trim() : undefined
  if (devWsDoUrl) {
    return { ...env, WS_DO_WORKER: withDevFallbackFetcher(env.WS_DO_WORKER, devWsDoUrl, token) }
  }
  if (!token || !env.WS_DO_WORKER) return env
  return {
    ...env,
    WS_DO_WORKER: withInternalTokenFetcher(
      env.WS_DO_WORKER as unknown as { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> },
      token,
    ) as unknown as Fetcher,
  }
}
const DLQ_QUEUE_NAME = "alook-queue-dlq"
const DLQ_MAX_PAYLOAD_CHARS = 16 * 1024

function isDeadLetterQueue(queueName: string | undefined): boolean {
  return queueName === DLQ_QUEUE_NAME || (typeof queueName === "string" && queueName.endsWith("-dlq"))
}

function createPrimaryDb(d1: D1Database): Database {
  const session = d1.withSession("first-primary")
  return createDb(session as unknown as Parameters<typeof createDb>[0])
}

function serializeDlqPayload(body: unknown): string {
  let raw: string
  try {
    raw = JSON.stringify(body) ?? "null"
  } catch {
    try {
      raw = String(body)
    } catch {
      raw = "[unserializable]"
    }
  }
  if (raw.length <= DLQ_MAX_PAYLOAD_CHARS) return raw
  return `${raw.slice(0, DLQ_MAX_PAYLOAD_CHARS - 12)}...[truncated]`
}

function extractDlqFields(msg: Message<unknown>): {
  id: string
  kind: string
  messageId: string
  targetId: string
  payloadJson: string
} {
  const fallbackId = typeof msg.id === "string" && msg.id.length > 0 ? msg.id : crypto.randomUUID()
  const payloadJson = serializeDlqPayload(msg.body)
  const parsed = parseQueueTask(msg.body)
  if (parsed.ok) {
    const task = parsed.task
    if (task.kind === "mobile-push-dismiss") {
      return {
        id: fallbackId,
        kind: task.kind,
        messageId: task.targetId ?? task.scope ?? "",
        targetId: task.viewerUserId,
        payloadJson,
      }
    }
    if (task.kind === "mobile-live-status") {
      return {
        id: fallbackId,
        kind: task.kind,
        messageId: String(task.revision),
        targetId: task.viewerUserId,
        payloadJson,
      }
    }
    const targetId = task.kind === "bot-wake" ? task.botUserId : task.userId
    return {
      id: fallbackId,
      kind: task.kind,
      messageId: task.messageId,
      targetId,
      payloadJson,
    }
  }
  const record = typeof msg.body === "object" && msg.body !== null && !Array.isArray(msg.body)
    ? (msg.body as Record<string, unknown>)
    : null
  return {
    id: fallbackId,
    kind: typeof record?.kind === "string" && record.kind.length > 0 ? record.kind : "unknown",
    messageId: typeof record?.messageId === "string" ? record.messageId : "",
    targetId:
      typeof record?.botUserId === "string"
        ? record.botUserId
        : typeof record?.userId === "string"
          ? record.userId
          : "",
    payloadJson,
  }
}

function finalizeDlqMessage(
  env: Env,
  msg: Message<unknown>,
  fields: { id: string; kind: string; messageId: string; targetId: string; payloadJson: string },
  persisted: boolean,
): void {
  log.error("queue_dlq_exhausted", {
    dlqId: fields.id,
    kind: fields.kind,
    messageId: fields.messageId,
    targetId: fields.targetId,
    persisted,
  })
  recordWorkerAnalyticsEvent(
    env.ANALYTICS,
    {
      kind: "operation",
      name: "queue.dlq_exhausted",
      surface: sanitizeAnalyticsSlug(fields.kind.replace(/-/g, "_"), "unknown"),
      outcome: "error",
      errorCode: persisted ? "dlq_exhausted" : "dlq_persist_failed",
    },
    QUEUE_ANALYTICS_DEFAULTS,
  )
  msg.ack()
}

function logDlqPersistFailed(
  fields: { id: string; kind: string; messageId: string; targetId: string },
  err: unknown,
): void {
  log.error("queue_dlq_persist_failed", {
    dlqId: fields.id,
    kind: fields.kind,
    messageId: fields.messageId,
    targetId: fields.targetId,
    errorName: err instanceof Error ? err.name : "unknown",
  })
}

async function consumeDeadLetterBatch(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  if (batch.messages.length === 0) return
  const db = createPrimaryDb(env.DB)
  const valid: Array<{
    msg: Message<unknown>
    fields: { id: string; kind: string; messageId: string; targetId: string; payloadJson: string }
  }> = []
  for (const msg of batch.messages) {
    const fallbackFields = {
      id: typeof msg.id === "string" && msg.id.length > 0 ? msg.id : "unknown",
      kind: "unknown",
      messageId: "",
      targetId: "",
      payloadJson: "[unserializable]",
    }
    try {
      valid.push({ msg, fields: extractDlqFields(msg) })
    } catch (err) {
      logDlqPersistFailed(fallbackFields, err)
      finalizeDlqMessage(env, msg, fallbackFields, false)
    }
  }
  if (valid.length === 0) return

  if (valid.length > 1) {
    let batchPersisted = false
    try {
      await queries.reliability.recordQueueDlqMessagesBatch(
        db,
        valid.map((entry) => entry.fields),
      )
      batchPersisted = true
    } catch {
      batchPersisted = false
    }
    if (batchPersisted) {
      for (const entry of valid) finalizeDlqMessage(env, entry.msg, entry.fields, true)
      return
    }
  }

  await mapWithConcurrency(valid, QUEUE_BATCH_CONCURRENCY, async ({ msg, fields }) => {
    let persisted = false
    try {
      await queries.reliability.recordQueueDlqMessage(db, fields)
      persisted = true
    } catch (err) {
      logDlqPersistFailed(fields, err)
    }
    finalizeDlqMessage(env, msg, fields, persisted)
  })
}

function dedupeQueueTasks(tasks: AlookQueueTask[]): AlookQueueTask[] {
  const seen = new Set<string>()
  return tasks.filter((task) => {
    const key = queueTaskIdentity(task)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

async function waitForDevHttpRetry(delayMs: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, delayMs))
}

function queueTaskLogRef(task: AlookQueueTask): string {
  if (task.kind === "mobile-push-dismiss") return task.targetId ?? task.scope ?? ""
  if (task.kind === "mobile-live-status") return String(task.revision)
  return task.messageId
}

async function resolveDevHttpTask(
  db: Database,
  env: Env,
  task: AlookQueueTask,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<boolean> {
  const runTask = () => (waitUntil
    ? executeQueueTask(db, env, task, undefined, { waitUntil })
    : executeQueueTask(db, env, task))
  for (let retryIndex = 0; retryIndex < DEV_HTTP_RETRY_DELAYS_MS.length; retryIndex++) {
    try {
      await runTask()
      return true
    } catch (err) {
      const attempt = retryIndex + 1
      const delayMs = DEV_HTTP_RETRY_DELAYS_MS[retryIndex]!
      log.warn("dev_http_queue_task_retrying", {
        kind: task.kind,
        messageId: queueTaskLogRef(task),
        attempt,
        delayMs,
        errorName: err instanceof Error ? err.name : "unknown",
      })
      await waitForDevHttpRetry(delayMs)
    }
  }

  try {
    await runTask()
    return true
  } catch (err) {
    log.warn("dev_http_queue_task_exhausted", {
      kind: task.kind,
      messageId: queueTaskLogRef(task),
      attempts: DEV_HTTP_MAX_ATTEMPTS,
      errorName: err instanceof Error ? err.name : "unknown",
    })
    return false
  }
}

export default {

  async queue(batch: MessageBatch<unknown>, env: Env, ctx?: ExecutionContext): Promise<void> {
    if (isDeadLetterQueue(batch.queue)) {
      await consumeDeadLetterBatch(batch, env)
      return
    }
    const waitUntil = ctx ? (promise: Promise<unknown>) => ctx.waitUntil(promise) : undefined
    const botWakeEntries: Array<{ msg: Message<unknown>; task: Extract<AlookQueueTask, { kind: "bot-wake" }> }> = []
    const otherEntries: Array<{ msg: Message<unknown>; task: AlookQueueTask }> = []
    for (const msg of batch.messages) {
      const parsed = parseQueueTask(msg.body)
      if (!parsed.ok) {
        log.warn("queue_task_ignored", { reason: parsed.reason })
        msg.ack()
        continue
      }
      if (parsed.task.kind === "bot-wake") {
        botWakeEntries.push({ msg, task: parsed.task })
      } else {
        otherEntries.push({ msg, task: parsed.task })
      }
    }

    const prioritized: Array<{ msg: Message<unknown>; task: AlookQueueTask }> = [...botWakeEntries, ...otherEntries]
    if (prioritized.length === 0) return

    const db = createPrimaryDb(env.DB)
    const baseRuntimeEnv = withAuthEnv(env)
    let mobileEntries = otherEntries
    let runtimeEnv = baseRuntimeEnv
    const mobileSecretSpecs = queueSecretSpecsForTasks(otherEntries.map((e) => e.task))
    if (mobileSecretSpecs.length > 0) {
      const secretStartedAt = Date.now()
      try {
        runtimeEnv = await resolveWorkerSecrets(baseRuntimeEnv, mobileSecretSpecs)
      } catch (err) {
        if (!(err instanceof SecretResolutionError)) throw err
        log.error("queue_secret_resolution_failed", {
          binding: err.binding,
          reason: err.reason,
        })
        const target = sanitizeAnalyticsSlug(err.binding, "unknown_secret")
        const durationMs = Math.max(0, Date.now() - secretStartedAt)
        for (const { msg, task } of otherEntries) {
          const { surface, actorId } = taskSurfaceAndActor(task)
          recordWorkerAnalyticsEvent(
            env.ANALYTICS,
            {
              kind: "operation",
              name: "queue.consume",
              ...(actorId ? { actorId } : {}),
              surface,
              target,
              outcome: "error",
              errorCode: `secret_${err.reason}`,
              durationMs,
            },
            QUEUE_ANALYTICS_DEFAULTS,
          )
          msg.retry({ delaySeconds: queueRetryDelaySeconds(msg.attempts) })
        }
        mobileEntries = []
      }
    }

    const runnable: Array<{ msg: Message<unknown>; task: AlookQueueTask }> = [
      ...botWakeEntries,
      ...mobileEntries,
    ]
    if (runnable.length === 0) return

    const botWakeTasks = botWakeEntries.map((e) => e.task)
    const botWakeBatchContext = botWakeTasks.length > 1
      ? createUnreadWakeBatchContext(db, runtimeEnv, botWakeTasks, {
          ...(waitUntil ? { waitUntil } : {}),
          coalesceByMachine: true,
        })
      : undefined
    const mobilePushTasks = mobileEntries
      .map((e) => e.task)
      .filter((t): t is MobilePushQueueTaskV1 => t.kind === "mobile-push")
    const mobilePushBatchContext = mobilePushTasks.length > 1
      ? createMobilePushBatchContext(db, mobilePushTasks, undefined, runtimeEnv)
      : undefined
    const mobilePushDismissTasks = mobileEntries
      .map((e) => e.task)
      .filter((t): t is MobilePushDismissQueueTaskV1 => t.kind === "mobile-push-dismiss")
    const mobilePushDismissBatchContext = mobilePushDismissTasks.length > 0
      ? createMobilePushDismissBatchContext(db, mobilePushDismissTasks)
      : undefined
    const mobileLiveStatusTasks = mobileEntries
      .map((e) => e.task)
      .filter((t): t is MobileLiveStatusQueueTaskV1 => t.kind === "mobile-live-status")
    const mobileLiveStatusBatchContext = mobileLiveStatusTasks.length > 0
      ? createMobileLiveStatusBatchContext(db, mobileLiveStatusTasks)
      : undefined

    await mapWithConcurrency(runnable, QUEUE_BATCH_CONCURRENCY, async ({ msg, task }) => {
      const startedAt = Date.now()
      const { surface, actorId } = taskSurfaceAndActor(task)
      try {
        const batchCtx = task.kind === "mobile-push" ? mobilePushBatchContext : undefined
        const dismissCtx = task.kind === "mobile-push-dismiss" ? mobilePushDismissBatchContext : undefined
        const liveStatusCtx = task.kind === "mobile-live-status" ? mobileLiveStatusBatchContext : undefined
        const wakeCtx = task.kind === "bot-wake" ? botWakeBatchContext : undefined
        const opts = waitUntil || batchCtx || dismissCtx || liveStatusCtx || wakeCtx
          ? {
              ...(waitUntil ? { waitUntil } : {}),
              ...(batchCtx ? { mobilePushBatchContext: batchCtx } : {}),
              ...(dismissCtx ? { mobilePushDismissBatchContext: dismissCtx } : {}),
              ...(liveStatusCtx ? { mobileLiveStatusBatchContext: liveStatusCtx } : {}),
              ...(wakeCtx ? { botWakeBatchContext: wakeCtx } : {}),
            }
          : undefined
        await (opts ? executeQueueTask(db, runtimeEnv, task, undefined, opts) : executeQueueTask(db, runtimeEnv, task))
        recordWorkerAnalyticsEvent(
          env.ANALYTICS,
          {
            kind: "operation",
            name: "queue.consume",
            ...(actorId ? { actorId } : {}),
            surface,
            outcome: "ok",
            durationMs: Date.now() - startedAt,
          },
          QUEUE_ANALYTICS_DEFAULTS,
        )
        msg.ack()
      } catch (err) {
        recordWorkerAnalyticsEvent(
          env.ANALYTICS,
          {
            kind: "operation",
            name: "queue.consume",
            ...(actorId ? { actorId } : {}),
            surface,
            outcome: "error",
            errorCode: "retry",
            durationMs: Date.now() - startedAt,
          },
          QUEUE_ANALYTICS_DEFAULTS,
        )
        log.warn("queue_task_failed_retrying", {
          kind: task.kind,
          messageId: queueTaskLogRef(task),
          errorName: err instanceof Error ? err.name : "unknown",
        })
        msg.retry({ delaySeconds: queueRetryDelaySeconds(msg.attempts) })
      }
    })
  },

  /**
   * Dev-only HTTP stand-in for the local Cloudflare Queue. Local Queues
   * simulation cannot bridge separate `wrangler dev`/`next dev` processes,
   * so `src/web`'s
   * `queue-transport.ts` calls this route (via the `QUEUE_WORKER` service
   * binding, `NODE_ENV === "development"` only) instead of
   * `TASK_QUEUE.sendBatch(...)`. Body is a JSON array of current v1 queue tasks. Runs the same handler as `queue()`, including current-D1
   * revalidation and, for bot wakes, the real forward to `alook-ws-do`.
   * There is no durable queue behind this dev path:
   * candidates get bounded in-process retries and exhausted stable keys are
   * returned visibly as a 207 partial result. A partial result is deliberately
   * not a 5xx because the caller's binding/HTTP fallback would otherwise
   * replay the full batch and duplicate already-successful siblings.
   */
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ status: "ok" })
    }

    if (!isDevHttpEnabled(env)) {
      return new Response("not found", { status: 404 })
    }

    const blocked = await guardInternalWorkerHttpRequest(request, {
      internalToken: env.ALOOK_INTERNAL_TOKEN,
    })
    if (blocked) return blocked

    if (request.method !== "POST") return new Response("method not allowed", { status: 405 })
    if (!isJsonContentType(request.headers.get("Content-Type"))) {
      return new Response("Unsupported Media Type", { status: 415 })
    }

    const bounded = await readBoundedJsonRequest(request, DEV_HTTP_MAX_BODY_BYTES)
    if (!bounded.ok) {
      if (bounded.reason === "oversized") {
        return new Response("payload too large", { status: 413 })
      }
      return new Response("invalid json body", { status: 400 })
    }
    const body = bounded.value
    if (Array.isArray(body) && body.length > DEV_HTTP_MAX_BATCH_TASKS) {
      return new Response("batch too large", { status: 400 })
    }

    const parsed = parseQueueTaskBatch(body)
    if (!parsed.ok) return new Response("invalid queue payload", { status: 400 })
    if (parsed.tasks.length === 0) return new Response(null, { status: 202 })

    const db = createPrimaryDb(env.DB)
    const uniqueTasks = dedupeQueueTasks(parsed.tasks)
    const devSecretSpecs = queueSecretSpecsForTasks(uniqueTasks)
    let runtimeEnv = withAuthEnv(env)
    if (devSecretSpecs.length > 0) {
      const secretStartedAt = Date.now()
      try {
        runtimeEnv = await resolveWorkerSecrets(runtimeEnv, devSecretSpecs)
      } catch (err) {
        if (!(err instanceof SecretResolutionError)) throw err
        log.error("queue_secret_resolution_failed", {
          binding: err.binding,
          reason: err.reason,
        })
        recordWorkerAnalyticsEvent(
          env.ANALYTICS,
          {
            kind: "operation",
            name: "worker.secret_resolve",
            surface: "queue_dev_http",
            target: sanitizeAnalyticsSlug(err.binding, "unknown_secret"),
            outcome: "error",
            errorCode: err.reason,
            durationMs: Math.max(0, Date.now() - secretStartedAt),
          },
          QUEUE_ANALYTICS_DEFAULTS,
        )
        return Response.json(
          { error: "service temporarily unavailable" },
          {
            status: 503,
            headers: { "Cache-Control": "no-store" },
          },
        )
      }
    }
    const waitUntil = ctx ? (promise: Promise<unknown>) => ctx.waitUntil(promise) : undefined
    const results = await mapWithConcurrency(
      uniqueTasks,
      QUEUE_BATCH_CONCURRENCY,
      async (task) => ({
        task,
        resolved: await resolveDevHttpTask(db, runtimeEnv, task, waitUntil),
      }),
    )
    const failed = results.filter((result) => !result.resolved).map((result) => result.task)
    if (failed.length > 0) return Response.json({ failed }, { status: 207 })

    return new Response(null, { status: 202 })
  },
} satisfies ExportedHandler<Env>
