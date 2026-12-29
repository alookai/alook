import {
  createLogger,
  type MobilePushDismissQueueTaskV1,
  type MobilePushDismissScope,
} from "@alook/shared"
import {
  notificationDeviceInstallationIdSchema,
  PUSH_INSTALLATION_ID_HEADER,
} from "./misc-domain"
import { enqueueQueueTasks, type ApiQueueEnv } from "./queue-producer"

const log = createLogger({ service: "api-mobile-push-dismiss" })
const LEGACY_INSTALLATION_ID_HEADER = "X-Alook-Installation-Id"

export function readExcludeInstallationId(headers: Headers): string | undefined {
  const raw = headers.get(PUSH_INSTALLATION_ID_HEADER)?.trim()
    || headers.get(LEGACY_INSTALLATION_ID_HEADER)?.trim()
  if (!raw) return undefined
  const parsed = notificationDeviceInstallationIdSchema.safeParse(raw)
  return parsed.success ? parsed.data : undefined
}

type EnqueueMobilePushDismissInput =
  | { viewerUserId: string; targetId: string; readThroughSeq: number }
  | { viewerUserId: string; scope: MobilePushDismissScope }

type EnqueueMobilePushDismissDeps = {
  env: ApiQueueEnv
  headers: Headers
  waitUntil?: (promise: Promise<unknown>) => void
}

export function enqueueMobilePushDismissBestEffort(
  deps: EnqueueMobilePushDismissDeps,
  input: EnqueueMobilePushDismissInput,
): void {
  if (
    process.env.NODE_ENV !== "development"
    && (!deps.env.TASK_QUEUE || typeof deps.env.TASK_QUEUE.sendBatch !== "function")
  ) {
    return
  }
  const excludeInstallationId = readExcludeInstallationId(deps.headers)
  const task: MobilePushDismissQueueTaskV1 = {
    version: 1,
    kind: "mobile-push-dismiss",
    viewerUserId: input.viewerUserId,
    ...("targetId" in input
      ? { targetId: input.targetId, readThroughSeq: input.readThroughSeq }
      : { scope: input.scope }),
    issuedAtMs: Date.now(),
    ...(excludeInstallationId ? { excludeInstallationId } : {}),
  }
  const delivery = enqueueQueueTasks(deps.env, [task]).catch((error) => {
    log.warn("mobile_push_dismiss_enqueue_failed", {
      viewerUserId: task.viewerUserId,
      targetId: task.targetId ?? null,
      scope: task.scope ?? null,
      errorName: error instanceof Error ? error.name : "unknown",
    })
  })
  deps.waitUntil?.(delivery)
}
