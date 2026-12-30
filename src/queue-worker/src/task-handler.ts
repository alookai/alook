import { createLogger, type AlookQueueTask } from "@alook/shared"
import { dispatchOneUnreadWake, type UnreadWakeBatchContext } from "@alook/shared/wake-dispatch"
import type { Database } from "@alook/shared/db"
import {
  processMobileLiveStatusTask,
  type MobileLiveStatusBatchContext,
} from "./mobile-live-status"
import { processMobilePush, type MobilePushBatchContext } from "./mobile-push"
import {
  processMobilePushDismiss,
  type MobilePushDismissBatchContext,
} from "./mobile-push-dismiss"

const log = createLogger({ service: "queue-worker-task-handler" })

type TaskHandlerDependencies = {
  dispatchWake: typeof dispatchOneUnreadWake
  processMobilePush: typeof processMobilePush
  processMobilePushDismiss?: typeof processMobilePushDismiss
  processMobileLiveStatus?: typeof processMobileLiveStatusTask
}

const defaultDependencies: TaskHandlerDependencies = {
  dispatchWake: dispatchOneUnreadWake,
  processMobilePush,
  processMobilePushDismiss,
  processMobileLiveStatus: processMobileLiveStatusTask,
}

type TaskHandlerOptions = {
  waitUntil?: (promise: Promise<unknown>) => void
  mobilePushBatchContext?: MobilePushBatchContext
  mobilePushDismissBatchContext?: MobilePushDismissBatchContext
  mobileLiveStatusBatchContext?: MobileLiveStatusBatchContext
  botWakeBatchContext?: UnreadWakeBatchContext
}

export async function executeQueueTask(
  db: Database,
  env: Env,
  task: AlookQueueTask,
  dependencies: TaskHandlerDependencies = defaultDependencies,
  options?: TaskHandlerOptions,
): Promise<void> {
  if (task.kind === "bot-wake") {
    const payload = { messageId: task.messageId, botUserId: task.botUserId }
    const dispatchOpts = {
      ...(options?.waitUntil ? { waitUntil: options.waitUntil } : {}),
      ...(options?.botWakeBatchContext ? { batchContext: options.botWakeBatchContext } : {}),
    }
    const result = Object.keys(dispatchOpts).length > 0
      ? await dependencies.dispatchWake(db, env, payload, dispatchOpts)
      : await dependencies.dispatchWake(db, env, payload)
    if (result.outcome === "skip") {
      log.info("bot_wake_skipped", {
        kind: task.kind,
        botUserId: task.botUserId,
        messageId: task.messageId,
        reason: result.reason,
      })
    } else if (result.outcome === "attempted_nowhere") {
      log.info("bot_wake_attempted_nowhere", {
        kind: task.kind,
        botUserId: task.botUserId,
        machineId: result.machineId,
      })
    }
    return
  }

  if (task.kind === "mobile-push-dismiss") {
    const runDismiss = dependencies.processMobilePushDismiss ?? processMobilePushDismiss
    try {
      const result = await runDismiss(
        db,
        env,
        task,
        undefined,
        options?.mobilePushDismissBatchContext,
      )
      log.info("mobile_push_dismiss_task_complete", {
        kind: task.kind,
        viewerUserId: task.viewerUserId,
        targetId: task.targetId ?? null,
        scope: task.scope ?? null,
        ...result,
      })
    } catch (error) {
      log.warn("mobile_push_dismiss_task_failed", {
        kind: task.kind,
        viewerUserId: task.viewerUserId,
        targetId: task.targetId ?? null,
        scope: task.scope ?? null,
        errorName: error instanceof Error ? error.name : "unknown",
      })
      throw error
    }
    return
  }

  if (task.kind === "mobile-live-status") {
    const runLiveStatus = dependencies.processMobileLiveStatus ?? processMobileLiveStatusTask
    try {
      const result = await runLiveStatus(
        db,
        env,
        task,
        undefined,
        options?.mobileLiveStatusBatchContext,
      )
      log.info("mobile_live_status_task_complete", {
        kind: task.kind,
        viewerUserId: task.viewerUserId,
        revision: task.revision,
        ...result,
      })
    } catch (error) {
      log.warn("mobile_live_status_task_failed", {
        kind: task.kind,
        viewerUserId: task.viewerUserId,
        revision: task.revision,
        errorName: error instanceof Error ? error.name : "unknown",
      })
      throw error
    }
    return
  }

  try {
    const result = await dependencies.processMobilePush(
      db,
      env,
      task,
      undefined,
      options?.mobilePushBatchContext,
    )
    log.info("mobile_push_task_complete", {
      kind: task.kind,
      messageId: task.messageId,
      userId: task.userId,
      ...result,
    })
  } catch (error) {
    log.warn("mobile_push_task_failed", {
      kind: task.kind,
      messageId: task.messageId,
      userId: task.userId,
      errorName: error instanceof Error ? error.name : "unknown",
    })
    throw error
  }
}
