import {
  createLogger,
  REMOTE_TRANSFER_R2_PREFIX,
  WORK_THREAD_ARCHIVED_TTL_MS,
  WORK_THREAD_AUTO_ARCHIVE_TTL_MS,
  WS_EVENTS,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import type { ApiEnv } from "../../types"
import { billingClient } from "../billing/client"
import { reconcileBilling } from "../billing/reconcile"
import type { ApiExecutionContextLike } from "../broadcast"
import { getPrimaryDb } from "../db"
import { broadcastToUserSafe } from "../fanout"
import {
  communityMediaCleanupErrorCategory,
  deleteCommunityMediaObjects,
} from "../media-cleanup"
import { executeAccountDeletion } from "../account-deletion"
import { scheduleWorkSessionClose } from "../work-thread"
import { deleteWorkThreadAndFanout } from "../work-thread-delete"

const log = createLogger({ service: "account-maintenance" })
const billingCursorKey = "account-maintenance:billing-cursor"
const orphanAttachmentCursorKey = "account-maintenance:orphan-attachment-cursor"
const RELIABILITY_BUDGET_MS = 2 * 60_000
const RELIABILITY_BATCH_LIMIT = 200
const MEDIA_CLEANUP_FALLBACK_MAX_CONSECUTIVE_FAILURES = 3
const ARCHIVED_WORK_THREAD_PURGE_LIMIT = 50
const INACTIVE_WORK_THREAD_AUTO_ARCHIVE_LIMIT = 50
const EPHEMERAL_TRANSFER_ORPHAN_GRACE_MS = 10 * 60_000

async function recordMediaCleanupRowFailure(
  db: Database,
  row: { r2Key: string; attempts: number },
  error: unknown,
  resolvedKeys: string[],
): Promise<string> {
  const nextAttempts = row.attempts + 1
  const errorCategory = communityMediaCleanupErrorCategory(error)
  if (nextAttempts >= queries.reliability.MEDIA_CLEANUP_MAX_ATTEMPTS) {
    log.error("community_media_cleanup_retry_exhausted", {
      r2Key: row.r2Key,
      attempts: nextAttempts,
      errorCategory,
    })
    resolvedKeys.push(row.r2Key)
  } else {
    await queries.reliability.reschedulePendingMediaCleanupKey(db, row.r2Key, {
      attempts: nextAttempts,
      nextRetryAt: queries.reliability.nextMediaCleanupRetryAt(nextAttempts, Date.now()),
      lastError: errorCategory,
    })
  }
  return errorCategory
}

async function purgeExpiredArchivedWorkThreads(
  db: Database,
  env: ApiEnv,
  ctx: ApiExecutionContextLike | undefined,
  deadline: number,
): Promise<void> {
  if (Date.now() >= deadline) return
  try {
    const cutoffIso = new Date(Date.now() - WORK_THREAD_ARCHIVED_TTL_MS).toISOString()
    const expired = await queries.communityWorkThread.listExpiredArchivedWorkThreads(
      db,
      cutoffIso,
      ARCHIVED_WORK_THREAD_PURGE_LIMIT,
    )
    if (expired.length === 0) return
    const fanoutDeps = { db, env, executionCtx: ctx }
    for (const row of expired) {
      if (Date.now() >= deadline) break
      try {
        await deleteWorkThreadAndFanout(fanoutDeps, {
          channelId: row.channelId,
          ownerUserId: row.ownerUserId,
          machineId: row.machineId,
          requireWorkThreadArchivedBefore: cutoffIso,
          mediaCleanupWarningEvent: "archived_work_thread_purge_media_cleanup_failed",
        })
      } catch {
        log.warn("archived_work_thread_purge_failed", { channelId: row.channelId })
      }
    }
  } catch {
    log.warn("archived_work_thread_purge_pass_failed")
  }
}

async function autoArchiveInactiveWorkThreads(
  db: Database,
  env: ApiEnv,
  ctx: ApiExecutionContextLike | undefined,
  deadline: number,
): Promise<void> {
  if (Date.now() >= deadline) return
  try {
    const cutoffIso = new Date(Date.now() - WORK_THREAD_AUTO_ARCHIVE_TTL_MS).toISOString()
    const inactive = await queries.communityWorkThread.listInactiveWorkThreadsForAutoArchive(
      db,
      cutoffIso,
      INACTIVE_WORK_THREAD_AUTO_ARCHIVE_LIMIT,
    )
    if (inactive.length === 0) return
    const fanoutDeps = { db, env, executionCtx: ctx }
    for (const row of inactive) {
      if (Date.now() >= deadline) break
      try {
        const archived = await queries.communityWorkThread.autoArchiveInactiveWorkThread(db, {
          channelId: row.channelId,
          ownerUserId: row.ownerUserId,
          cutoffIso,
        })
        if (!archived) continue
        scheduleWorkSessionClose(env, ctx, archived.machineId, archived.channelId)
        const summary = queries.communityWorkThread.toWorkThreadSummary(archived)
        await Promise.allSettled([
          broadcastToUserSafe(fanoutDeps, row.ownerUserId, {
            type: WS_EVENTS.WORK_THREAD_UPDATED,
            channelId: summary.channelId,
            thread: summary,
          }),
          broadcastToUserSafe(fanoutDeps, row.ownerUserId, {
            type: WS_EVENTS.UNREAD_BUMP,
            userId: row.ownerUserId,
            channelId: summary.channelId,
          }),
        ])
      } catch {
        log.warn("inactive_work_thread_auto_archive_failed", { channelId: row.channelId })
      }
    }
  } catch {
    log.warn("inactive_work_thread_auto_archive_pass_failed")
  }
}

async function maintainReliabilityStorage(
  db: Database,
  env: ApiEnv,
  ctx?: ApiExecutionContextLike,
) {
  const deadline = Date.now() + RELIABILITY_BUDGET_MS

  await purgeExpiredArchivedWorkThreads(db, env, ctx, deadline)
  await autoArchiveInactiveWorkThreads(db, env, ctx, deadline)

  if (Date.now() < deadline && env.COMMUNITY_MEDIA) {
    try {
      const nowIso = new Date().toISOString()
      const dueRows = await queries.reliability.listDuePendingMediaCleanup(db, nowIso, RELIABILITY_BATCH_LIMIT)
      if (dueRows.length > 0) {
        const referenced = await queries.reliability.findReferencedAttachmentMediaKeys(
          db,
          dueRows.map((row) => row.r2Key),
        )
        const resolvedKeys = dueRows.filter((row) => referenced.has(row.r2Key)).map((row) => row.r2Key)
        const unreferencedRows = dueRows.filter((row) => !referenced.has(row.r2Key))
        try {
          let runPerKey = unreferencedRows.length === 1
          if (unreferencedRows.length > 1 && Date.now() < deadline) {
            try {
              await deleteCommunityMediaObjects(env.COMMUNITY_MEDIA, unreferencedRows.map((row) => row.r2Key))
              resolvedKeys.push(...unreferencedRows.map((row) => row.r2Key))
            } catch (batchError) {
              log.warn("media_cleanup_batch_delete_failed", {
                keyCount: unreferencedRows.length,
                errorCategory: communityMediaCleanupErrorCategory(batchError),
              })
              runPerKey = true
            }
          }
          if (runPerKey) {
            let consecutiveFailures = 0
            for (let i = 0; i < unreferencedRows.length; i += 1) {
              if (Date.now() >= deadline) break
              const row = unreferencedRows[i]!
              try {
                await deleteCommunityMediaObjects(env.COMMUNITY_MEDIA, [row.r2Key])
                resolvedKeys.push(row.r2Key)
                consecutiveFailures = 0
              } catch (error) {
                const errorCategory = await recordMediaCleanupRowFailure(db, row, error, resolvedKeys)
                consecutiveFailures += 1
                if (consecutiveFailures >= MEDIA_CLEANUP_FALLBACK_MAX_CONSECUTIVE_FAILURES) {
                  log.warn("media_cleanup_fallback_circuit_open", {
                    remaining: unreferencedRows.length - i - 1,
                    errorCategory,
                  })
                  break
                }
              }
            }
          }
        } finally {
          if (resolvedKeys.length > 0) {
            await queries.reliability.deletePendingMediaCleanupKeys(db, resolvedKeys)
          }
        }
      }
    } catch {
      log.warn("media_cleanup_retry_pass_failed")
    }
  }

  if (Date.now() < deadline && env.COMMUNITY_MEDIA) {
    let cursor: queries.reliability.OrphanAttachmentGcCursor | undefined
    try {
      const saved = await env.CACHE_KV.get<queries.reliability.OrphanAttachmentGcCursor>(
        orphanAttachmentCursorKey,
        "json",
      )
      if (saved && typeof saved.createdAt === "string" && typeof saved.id === "string") {
        cursor = saved
      }
    } catch {
      log.warn("orphan_attachment_cursor_read_failed")
    }

    try {
      const cutoffIso = new Date(Date.now() - queries.reliability.ORPHAN_ATTACHMENT_GRACE_MS).toISOString()
      const page = await queries.reliability.listAttachmentGcPage(
        db,
        cutoffIso,
        cursor,
        RELIABILITY_BATCH_LIMIT,
      )
      if (page.length === 0) {
        if (cursor) {
          try {
            await env.CACHE_KV.delete(orphanAttachmentCursorKey)
          } catch {
            log.warn("orphan_attachment_cursor_write_failed")
          }
        }
      } else {
        const boundIds = await queries.reliability.findBoundAttachmentIds(
          db,
          page.map((row) => row.id),
        )
        const candidateR2Keys: string[] = []
        let nextCursor: queries.reliability.OrphanAttachmentGcCursor | undefined
        let processedAll = true
        try {
          if (Date.now() >= deadline) {
            processedAll = false
          } else {
            const unboundIds = page.filter((row) => !boundIds.has(row.id)).map((row) => row.id)
            if (unboundIds.length > 0) {
              const deletedRows = await queries.reliability.deleteUnboundOrphanAttachments(
                db,
                unboundIds,
                cutoffIso,
              )
              for (const deleted of deletedRows) {
                candidateR2Keys.push(deleted.r2Key)
                if (deleted.thumbnailR2Key) candidateR2Keys.push(deleted.thumbnailR2Key)
              }
            }
            const lastRow = page[page.length - 1]!
            nextCursor = { createdAt: lastRow.createdAt, id: lastRow.id }
          }
        } finally {
          if (candidateR2Keys.length > 0) {
            const uniqueCandidateKeys = [...new Set(candidateR2Keys)]
            let keysToDelete = uniqueCandidateKeys
            try {
              const stillReferenced = await queries.reliability.findReferencedAttachmentMediaKeys(db, uniqueCandidateKeys)
              keysToDelete = uniqueCandidateKeys.filter((key) => !stillReferenced.has(key))
            } catch (error) {
              const errorCategory = communityMediaCleanupErrorCategory(error)
              log.warn("orphan_attachment_ref_check_failed", {
                keyCount: uniqueCandidateKeys.length,
                errorCategory,
              })
              await queries.reliability
                .enqueuePendingMediaCleanupKeys(db, uniqueCandidateKeys, {
                  lastError: errorCategory,
                })
                .catch(() => {})
              keysToDelete = []
            }
            if (keysToDelete.length > 0) {
              try {
                await deleteCommunityMediaObjects(env.COMMUNITY_MEDIA, keysToDelete)
              } catch (error) {
                const errorCategory = communityMediaCleanupErrorCategory(error)
                log.warn("orphan_attachment_r2_delete_failed", {
                  keyCount: keysToDelete.length,
                  errorCategory,
                })
                await queries.reliability
                  .enqueuePendingMediaCleanupKeys(db, keysToDelete, {
                    lastError: errorCategory,
                  })
                  .catch(() => {})
              }
            }
          }
        }

        try {
          if (processedAll && page.length < RELIABILITY_BATCH_LIMIT) {
            if (cursor) await env.CACHE_KV.delete(orphanAttachmentCursorKey)
          } else if (nextCursor) {
            await env.CACHE_KV.put(orphanAttachmentCursorKey, JSON.stringify(nextCursor))
          }
        } catch {
          log.warn("orphan_attachment_cursor_write_failed")
        }
      }
    } catch {
      log.warn("orphan_attachment_gc_pass_failed")
    }
  }

  if (Date.now() < deadline && env.COMMUNITY_MEDIA && typeof env.COMMUNITY_MEDIA.list === "function") {
    try {
      const now = Date.now()
      let cursor: string | undefined
      for (let page = 0; page < 10 && Date.now() < deadline; page += 1) {
        const listed = await env.COMMUNITY_MEDIA.list({
          prefix: REMOTE_TRANSFER_R2_PREFIX,
          limit: RELIABILITY_BATCH_LIMIT,
          include: ["customMetadata"],
          ...(cursor ? { cursor } : {}),
        })
        const expiredKeys = listed.objects
          .filter((obj) => {
            const expiresAt = Number(obj.customMetadata?.expiresAt ?? "0")
            if (Number.isFinite(expiresAt) && expiresAt > 0) return expiresAt <= now
            return obj.uploaded instanceof Date && now - obj.uploaded.getTime() >= EPHEMERAL_TRANSFER_ORPHAN_GRACE_MS
          })
          .map((obj) => obj.key)
        if (expiredKeys.length > 0) {
          await deleteCommunityMediaObjects(env.COMMUNITY_MEDIA, expiredKeys)
        }
        if (!listed.truncated || !listed.cursor) break
        cursor = listed.cursor
      }
    } catch {
      log.warn("ephemeral_transfer_orphan_purge_failed")
    }
  }

  if (Date.now() < deadline) {
    try {
      const dlqCutoffIso = new Date(Date.now() - queries.reliability.QUEUE_DLQ_RETENTION_MS).toISOString()
      await queries.reliability.pruneExpiredQueueDlqRecords(db, dlqCutoffIso, RELIABILITY_BATCH_LIMIT)
    } catch {
      log.warn("queue_dlq_prune_failed")
    }
  }

  if (Date.now() < deadline) {
    try {
      await queries.reliability.pruneExpiredIdempotencyKeys(db, new Date().toISOString(), RELIABILITY_BATCH_LIMIT)
    } catch {
      log.warn("idempotency_key_prune_failed")
    }
  }
}

export async function maintainAccounts(
  env: ApiEnv,
  ctx: ApiExecutionContextLike | undefined,
) {
  const db = getPrimaryDb(env.DB)
  const deletionDeadline = Date.now() + 4 * 60_000
  for (const { id } of await queries.accountDeletion.listPendingAccountDeletions(db)) {
    if (Date.now() >= deletionDeadline) break
    await executeAccountDeletion(db, env, ctx, id)
  }
  const billingDeadline = Date.now() + 4 * 60_000
  let cursor: queries.billing.BillingRecoveryCursor | undefined
  try {
    const saved = await env.CACHE_KV.get<queries.billing.BillingRecoveryCursor>(billingCursorKey, "json")
    if (saved && typeof saved.updatedAt === "string" && typeof saved.userId === "string") cursor = saved
  } catch {
    log.warn("billing_recovery_cursor_read_failed")
  }
  const seen = new Set<string>()
  let advanced = false
  let persistCursor = true
  let restarted = false
  try {
    while (Date.now() < billingDeadline && seen.size < 25) {
      const page = await queries.billing.listBillingRecoveryPage(db, cursor)
      if (page.length === 0) {
        if (!restarted && cursor && seen.size === 0) {
          cursor = undefined
          restarted = true
          continue
        }
        break
      }
      for (const row of page) {
        if (Date.now() >= billingDeadline || seen.size >= 25) break
        cursor = { updatedAt: row.updatedAt, userId: row.userId }
        advanced = true
        if (row.deletedAt !== null || seen.has(row.userId)) continue
        seen.add(row.userId)
        let recorded = false
        try {
          await queries.billing.recordBillingRecoveryAttempt(db, row.userId)
          recorded = true
          await reconcileBilling(db, billingClient(env), env, row.userId)
        } catch {
          if (!recorded) persistCursor = false
          log.warn("billing_recovery_failed", { userId: row.userId })
        }
      }
    }
  } finally {
    if (advanced && persistCursor && cursor) {
      try {
        await env.CACHE_KV.put(billingCursorKey, JSON.stringify(cursor))
      } catch {
        log.warn("billing_recovery_cursor_write_failed")
      }
    }
  }
  await maintainReliabilityStorage(db, env, ctx)
}
