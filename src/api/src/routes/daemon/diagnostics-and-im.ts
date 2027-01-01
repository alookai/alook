import {
  DEFAULT_EMAIL_FOLDER_OR_LABEL,
  DEFAULT_EMAIL_OUTBOUND_POLICY,
  DEFAULT_EMAIL_READ_SCOPE,
  DEFAULT_EMAIL_REPLY_MODE,
  DIAGNOSTIC_GZIP_MAX_BYTES,
  DaemonImDeliveryReportSchema,
  DiagnosticReportIdSchema,
  createLogger,
  mapReplyModeToOutboundPolicy,
  mapWithConcurrency,
  type BotDaemonTriggerProvider,
  type DaemonImTriggerConfig,
  type DiagnosticReportFailureCode,
} from "@alook/shared"
import { createUnreadWakeBatchContext, dispatchOneUnreadWake } from "@alook/shared/wake-dispatch"
import { OwnerAuthEnvelopeSchema, type OwnerAuthEnvelope } from "@alook/shared/owner-auth"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { requireDaemonAuth } from "../../middleware/auth"
import { validateJson } from "../../middleware/validation"
import {
  broadcastBotAuditEvent,
  resyncSystemPrivateInboxForBots,
} from "../../services/daemon-im-audit"
import { getDb, getPrimaryDb } from "../../services/db"
import { diagOwnerAuthKvKey, pushDiagnosticReportToMachine } from "../../services/bot-push-commands"
import {
  createDiagnosticUploadQueryPort,
  createDiagnosticUploadService,
  type ApiDiagnosticUploadResult,
} from "../../services/diagnostic-upload"
import { fetchUserOwnerSecurity } from "../../services/owner-security"
import { wsDoFetch } from "../../services/ws-do-client"
import { tryGetExecutionCtx } from "../route-helpers"
import type { AppEnv } from "../../types"

const resyncLog = createLogger({ service: "api-community-daemon-resync" })

const DAEMON_FAILURE_CODES = new Set<DiagnosticReportFailureCode>([
  "diagnostics_unavailable",
  "collector_busy",
  "bot_not_bound",
  "collection_failed",
  "local_artifact_invalid",
  "bundle_too_large",
  "upload_failed",
])

// Each unread wake executes 2 concurrent DO fetches (wake + audit), so cap at 3 (3 * 2 = 6).
const RESYNC_BOT_CONCURRENCY = 3

function diagnosticFailStatus(result: ApiDiagnosticUploadResult): 200 | 400 | 404 | 409 | 503 {
  if (result.kind === "retryable") return 503
  if (result.kind === "rejected") return result.status
  return result.status === "failed" ? 200 : 409
}

function diagnosticUploadStatus(result: ApiDiagnosticUploadResult): 200 | 400 | 404 | 409 | 503 {
  if (result.kind === "retryable") return 503
  if (result.kind === "rejected") return result.status
  return result.status === "uploaded" ? 200 : 409
}

function parseFailureCode(value: unknown): DiagnosticReportFailureCode | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  if (
    Object.keys(body).length !== 2
    || body.status !== "failed"
    || typeof body.failureCode !== "string"
  ) {
    return null
  }
  return DAEMON_FAILURE_CODES.has(body.failureCode as DiagnosticReportFailureCode)
    ? (body.failureCode as DiagnosticReportFailureCode)
    : null
}

export const daemonDiagnosticsAndImRoutes = new Hono<AppEnv>()
  .patch("/diagnostics/:reportId", requireDaemonAuth(), async (c) => {
    const daemon = c.get("daemonAuth")!
    const parsedReportId = DiagnosticReportIdSchema.safeParse(c.req.param("reportId"))
    if (!parsedReportId.success) {
      return c.json({ error: "invalid diagnostic report id" }, 400)
    }
    let value: unknown
    try {
      value = await c.req.json()
    } catch {
      return c.json({ error: "invalid diagnostic failure body" }, 400)
    }
    const failureCode = parseFailureCode(value)
    if (!failureCode) {
      return c.json({ error: "invalid diagnostic failure body" }, 400)
    }

    const db = getPrimaryDb(c.env.DB)
    const service = createDiagnosticUploadService({
      bucket: c.env.BUG_REPORTS,
      queries: createDiagnosticUploadQueryPort(db),
    })
    const result = await service.fail({
      reportId: parsedReportId.data,
      machineId: daemon.machineId,
      failureCode,
    })
    return c.json(result, diagnosticFailStatus(result))
  })
  .put("/diagnostics/:reportId/bundle", requireDaemonAuth(), async (c) => {
    const daemon = c.get("daemonAuth")!
    const parsedReportId = DiagnosticReportIdSchema.safeParse(c.req.param("reportId"))
    if (!parsedReportId.success) {
      return c.json({ error: "invalid diagnostic report id" }, 400)
    }
    if (
      c.req.raw.headers.get("content-type") !== "application/x-ndjson"
      || c.req.raw.headers.get("content-encoding") !== "gzip"
    ) {
      return c.json({ error: "invalid diagnostic content headers" }, 400)
    }
    const rawLength = c.req.raw.headers.get("content-length")
    if (!rawLength || !/^[1-9][0-9]*$/.test(rawLength)) {
      return c.json({ error: "invalid diagnostic content length" }, 400)
    }
    const sizeBytes = Number(rawLength)
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes > DIAGNOSTIC_GZIP_MAX_BYTES) {
      return c.json({ error: "invalid diagnostic content length" }, 400)
    }
    const sha256 = c.req.raw.headers.get("x-alook-content-sha256")
    if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256) || c.req.raw.body === null) {
      return c.json({ error: "invalid diagnostic upload" }, 400)
    }

    const db = getPrimaryDb(c.env.DB)
    const service = createDiagnosticUploadService({
      bucket: c.env.BUG_REPORTS,
      queries: createDiagnosticUploadQueryPort(db),
    })
    const result = await service.upload({
      reportId: parsedReportId.data,
      machineId: daemon.machineId,
      sizeBytes,
      sha256,
      body: c.req.raw.body,
    })
    return c.json(result, diagnosticUploadStatus(result))
  })
  .post("/resync-diagnostics", requireDaemonAuth(), async (c) => {
    const daemon = c.get("daemonAuth")!
    const db = getPrimaryDb(c.env.DB)
    const nowMs = Date.now()
    await queries.communityDiagnosticReport.timeoutPendingDiagnosticReportsForMachine(db, {
      machineId: daemon.machineId,
      nowMs,
    })
    const reports = await queries.communityDiagnosticReport.listPendingDiagnosticReportsForMachine(
      db,
      {
        machineId: daemon.machineId,
        nowMs,
      },
    )

    let attempted = 0
    let ambiguous = 0
    for (const report of reports) {
      let ownerAuth: OwnerAuthEnvelope | undefined
      if (c.env.CACHE_KV) {
        const rawAuth = await c.env.CACHE_KV.get(diagOwnerAuthKvKey(report.id)).catch(() => null)
        if (rawAuth) {
          try {
            const parsed = OwnerAuthEnvelopeSchema.safeParse(JSON.parse(rawAuth))
            if (parsed.success) ownerAuth = parsed.data
          } catch {}
        }
      }
      const outcome = await pushDiagnosticReportToMachine(c.env, daemon.machineId, {
        reportId: report.id,
        agentId: report.agentId,
        fromMs: report.fromMs,
        deadlineAt: report.deadlineAt,
        clientNonce: report.clientNonce,
        ...(ownerAuth ? { ownerAuth } : {}),
      })
      if (outcome.kind === "attempted") attempted++
      else if (outcome.kind === "ambiguous") ambiguous++
    }
    return c.json({ pending: reports.length, attempted, ambiguous }, 200)
  })
  .get("/im-triggers", requireDaemonAuth(), async (c) => {
    const daemon = c.get("daemonAuth")!
    const db = getDb(c.env.DB)
    const bots = await queries.communityBot.listBotsForMachine(db, daemon.machineId, {
      includeInactive: false,
    })
    const botIds = bots.map((bot) => bot.id)
    const rows = await queries.communityBotWebhook.listDaemonPollImTriggersForBots(
      db,
      daemon.userId,
      botIds,
    )
    const triggers: DaemonImTriggerConfig[] = rows
      .filter(
        (row): row is typeof row & { provider: BotDaemonTriggerProvider } =>
          row.provider === "wechat" || row.provider === "gmail",
      )
      .map((row) => ({
        triggerId: row.id,
        botId: row.botUserId,
        provider: row.provider,
        name: row.name,
        enabled: row.enabled,
        accessPolicy: row.config.accessPolicy,
        allowedSenders: row.config.allowedSenders,
        instruction: row.instruction,
        ...(row.category === "email"
          ? (() => {
              const replyMode = row.config.replyMode ?? DEFAULT_EMAIL_REPLY_MODE
              const outboundPolicy = mapReplyModeToOutboundPolicy(
                replyMode, row.config.outboundPolicy ?? DEFAULT_EMAIL_OUTBOUND_POLICY,
              )
              return {
                accountEmail: row.config.accountEmail ?? null,
                folderOrLabel: row.config.folderOrLabel ?? DEFAULT_EMAIL_FOLDER_OR_LABEL,
                outboundPolicy,
                ...(replyMode !== DEFAULT_EMAIL_REPLY_MODE ? { replyMode } : {}),
                readScope: row.config.readScope ?? DEFAULT_EMAIL_READ_SCOPE,
              }
            })()
          : {}),
      }))
    return c.json({ triggers }, 200)
  })
  .get("/owner-revocations", requireDaemonAuth(), async (c) => {
    const daemon = c.get("daemonAuth")!
    const fetched = await fetchUserOwnerSecurity<{ revocationList?: unknown }>(
      c.env,
      daemon.userId,
      "revocations",
    )
    if (!fetched.ok) return fetched.response
    return c.json({ revocationList: fetched.data.revocationList ?? null }, 200)
  })
  .post(
    "/im-deliveries",
    requireDaemonAuth(),
    validateJson(DaemonImDeliveryReportSchema),
    async (c) => {
      const daemon = c.get("daemonAuth")!
      const body = c.req.valid("json")
      const db = getPrimaryDb(c.env.DB)

      const bot = await queries.communityBot.getBotOwnedBy(db, body.botId, daemon.userId)
      if (!bot || bot.machineId !== daemon.machineId) {
        return c.json({ error: "bot not bound to this machine" }, 404)
      }

      const trigger = await queries.communityBotWebhook.getBotWebhookById(
        db,
        daemon.userId,
        body.botId,
        body.triggerId,
      )
      if (!trigger || trigger.transport !== "daemon_poll") {
        return c.json({ error: "daemon IM trigger not found" }, 404)
      }

      const { inserted, delivery } = await queries.communityBotWebhook.createBotWebhookDelivery(
        db,
        {
          webhookId: trigger.id,
          ownerUserId: daemon.userId,
          botUserId: body.botId,
          externalDeliveryId: body.externalDeliveryId ?? null,
          direction: body.direction,
          senderId: body.senderId ?? null,
          senderLabel: body.senderLabel ?? null,
          chatLabel: body.chatLabel ?? null,
          eventType: body.eventType,
          summary: body.summary,
          promptText: "",
          status: body.status,
          lastError: body.lastError ?? null,
          nowMs: body.occurredAtMs,
        },
      )

      if (
        inserted
        && body.recordAuditWake === true
        && body.direction === "inbound"
        && body.status === "dispatched"
        && (trigger.provider === "telegram"
          || trigger.provider === "feishu"
          || trigger.provider === "lark"
          || trigger.provider === "slack"
          || trigger.provider === "wechat")
      ) {
        const payload = {
          reason: "im" as const,
          triggerId: trigger.id,
          triggerName: trigger.name.slice(0, 120),
          platform:
            trigger.provider === "feishu" && trigger.config.region === "global"
              ? ("lark" as const)
              : trigger.provider,
          senderLabel: (
            body.senderLabel?.trim()
            || body.senderId?.trim()
            || "Unknown sender"
          ).slice(0, 120),
          ...(body.chatLabel?.trim() ? { chatLabel: body.chatLabel.trim().slice(0, 120) } : {}),
          summary: body.summary.slice(0, 240),
        }
        try {
          const insertedAudit = await queries.communityBotAuditLog.insertBotAuditWakeTrigger(db, {
            botId: body.botId,
            launchId: delivery.id,
            payload,
          })
          if (insertedAudit) {
            await broadcastBotAuditEvent(c.env, {
              botId: body.botId,
              ownerUserId: daemon.userId,
              id: insertedAudit.id,
              kind: "wake_trigger",
              payload,
              createdAt: insertedAudit.createdAt,
              launchId: delivery.id,
            }).catch(() => undefined)
          }
        } catch {
          // Best-effort Activity Log recording.
        }
      }

      return c.json({ ok: true, deliveryId: delivery.id, inserted }, 200)
    },
  )
  .post("/resync-wakes", requireDaemonAuth(), async (c) => {
    const daemon = c.get("daemonAuth")!
    const db = getPrimaryDb(c.env.DB)
    const wakeEnv = {
      WS_DO_WORKER: {
        fetch(input: string, init: RequestInit = {}) {
          const url = new URL(input)
          return wsDoFetch(c.env, url.pathname + url.search, init, {
            label: daemon.machineId,
            type: "agent:wake",
          })
        },
      },
    }
    const bots = await withD1Retry(
      () => queries.communityBot.listBotsForMachine(db, daemon.machineId),
      { route: "community/daemon/resync-wakes:list-bots" },
    )
    if (bots.length === 0) {
      return c.json({ attempted: 0, markedBotIds: [] }, 200)
    }

    const botIds = bots.map((bot) => bot.id)
    const isRealDb = typeof (db as { select?: unknown })?.select === "function"
    const canBatchSettings =
      typeof queries.communityNotificationEligibility?.loadNotificationSettingLookupsForUsers
        === "function"
    const canPrefilterMarks =
      typeof queries.communityMessageMark?.listUserIdsWithAnyMarks === "function"
    const canBatchResync =
      isRealDb
      && canBatchSettings
      && typeof queries.communityBatchResync?.listAccessVisibleAnchorScopesForUsers === "function"
      && typeof queries.communityBatchResync?.getLatestUnreadMessagesForAgents === "function"
      && typeof queries.communityBatchResync?.listMarkedBotIdsWithVisibleMarks === "function"

    const executionCtx = tryGetExecutionCtx(c)
    const [settingsByBot, botIdsWithAnyMarks, privateInboxResync, batchedScopes] =
      await Promise.all([
        canBatchSettings
          ? withD1Retry(
              () =>
                queries.communityNotificationEligibility.loadNotificationSettingLookupsForUsers(
                  db,
                  botIds,
                  { includeServerDefaults: true },
                ),
              { route: "community/daemon/resync-wakes:notification-settings" },
            )
          : Promise.resolve(null),
        canPrefilterMarks
          ? withD1Retry(
              () =>
                queries.communityMessageMark.listUserIdsWithAnyMarks(db, botIds, {
                  actionableOnly: true,
                }),
              { route: "community/daemon/resync-wakes:mark-prefilter" },
            ).catch(() => null)
          : Promise.resolve(null),
        resyncSystemPrivateInboxForBots(db, c.env, daemon.userId, botIds, {
          ...(executionCtx ? { waitUntil: (promise) => executionCtx.waitUntil(promise) } : {}),
        }),
        canBatchResync
          ? withD1Retry(
              () => queries.communityBatchResync.listAccessVisibleAnchorScopesForUsers(db, botIds),
              { route: "community/daemon/resync-wakes:batch-visibility" },
            )
          : Promise.resolve(null),
      ])

    const wokenBotIds = new Set<string>(privateInboxResync.dispatchedBotIds ?? [])
    const anchorScopeByBot = new Map<
      string,
      Awaited<ReturnType<typeof queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser>>
    >(batchedScopes ?? [])

    let unreadOutcomes: boolean[]
    if (canBatchResync && batchedScopes && settingsByBot) {
      const latestUnreadByBot = await withD1Retry(
        () =>
          queries.communityBatchResync.getLatestUnreadMessagesForAgents(
            db,
            botIds,
            batchedScopes,
            settingsByBot,
          ),
        { route: "community/daemon/resync-wakes:batch-latest-unread" },
      )
      const botsWithUnread = bots.filter((bot) => latestUnreadByBot.get(bot.id) != null)
      if (botsWithUnread.length === 0) {
        unreadOutcomes = []
      } else {
        const unreadInputs = botsWithUnread.flatMap((bot) => {
          const entry = latestUnreadByBot.get(bot.id)!
          return [entry.messageId, ...(entry.extraMessageIds ?? [])].map((messageId) => ({
            messageId,
            botUserId: bot.id,
          }))
        })
        const batchContext = createUnreadWakeBatchContext(db, wakeEnv, unreadInputs, {
          coalesceByMachine: true,
          ...(executionCtx ? { waitUntil: (promise) => executionCtx.waitUntil(promise) } : {}),
        })
        unreadOutcomes = await Promise.all(
          unreadInputs.map(async (input) => {
            const result = await dispatchOneUnreadWake(db, wakeEnv, input, { batchContext })
            if (result.outcome === "attempted") {
              wokenBotIds.add(input.botUserId)
              return true
            }
            return false
          }),
        )
      }
    } else {
      const nestedOutcomes = await mapWithConcurrency(bots, RESYNC_BOT_CONCURRENCY, async (bot) => {
        const anchorScope = await withD1Retry(
          () => queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser(db, bot.id),
          { route: "community/daemon/resync-wakes:visibility" },
        )
        anchorScopeByBot.set(bot.id, anchorScope)
        if (anchorScope.anchorChannelIds.length === 0) return []

        const botSettings = settingsByBot?.get(bot.id)
        const latest = await withD1Retry(
          () =>
            queries.communityAgentInbox.getLatestUnreadMessageForAgent(db, bot.id, {
              anchorScope,
              ...(botSettings ? { settings: botSettings } : {}),
            }),
          { route: "community/daemon/resync-wakes:latest-unread" },
        )
        if (!latest) return []
        const results = await Promise.all(
          [latest.messageId, ...(latest.extraMessageIds ?? [])].map((messageId) =>
            dispatchOneUnreadWake(db, wakeEnv, { messageId, botUserId: bot.id }),
          ),
        )
        const attemptedList = results.map((r) => r.outcome === "attempted")
        if (attemptedList.some(Boolean)) wokenBotIds.add(bot.id)
        return attemptedList
      })
      unreadOutcomes = nestedOutcomes.flat()
    }

    const attempted = privateInboxResync.dispatched + unreadOutcomes.filter(Boolean).length
    const botsToCheckMarks = bots.filter((bot) => {
      if (wokenBotIds.has(bot.id)) return false
      const anchorScope = anchorScopeByBot.get(bot.id)
      if (!anchorScope || anchorScope.anchorChannelIds.length === 0) return false
      if (botIdsWithAnyMarks !== null && !botIdsWithAnyMarks.has(bot.id)) return false
      return true
    })

    let markedBotIds: string[]
    if (canBatchResync && botsToCheckMarks.length > 0) {
      try {
        const markedSet = await withD1Retry(
          () =>
            queries.communityBatchResync.listMarkedBotIdsWithVisibleMarks(
              db,
              botsToCheckMarks.map((bot) => ({
                botId: bot.id,
                anchorChannelIds: anchorScopeByBot.get(bot.id)!.anchorChannelIds,
              })),
              { actionableOnly: true },
            ),
          { route: "community/daemon/resync-wakes:batch-count-marks" },
        )
        markedBotIds = botsToCheckMarks
          .filter((bot) => markedSet.has(bot.id))
          .map((bot) => bot.id)
      } catch (err: unknown) {
        resyncLog.warn("community_resync_wakes_batch_marked_count_failed", {
          botCount: botsToCheckMarks.length,
          err: err instanceof Error ? err.message : String(err),
        })
        markedBotIds = []
      }
    } else {
      const markResults = await mapWithConcurrency(
        botsToCheckMarks,
        RESYNC_BOT_CONCURRENCY,
        async (bot) => {
          const anchorScope = anchorScopeByBot.get(bot.id)!
          const markedCount = await withD1Retry(
            () =>
              queries.communityMessageMark.countMarksForUser(db, bot.id, {
                visibleAnchorChannelIds: anchorScope.anchorChannelIds,
                actionableOnly: true,
              }),
            { route: "community/daemon/resync-wakes:count-marks" },
          ).catch((err: unknown) => {
            resyncLog.warn("community_resync_wakes_marked_count_failed", {
              botUserId: bot.id,
              err: err instanceof Error ? err.message : String(err),
            })
            return 0
          })
          return markedCount > 0 ? bot.id : null
        },
      )
      markedBotIds = markResults.filter((id): id is string => id !== null)
    }

    return c.json({ attempted, markedBotIds }, 200)
  })
