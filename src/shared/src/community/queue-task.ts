export type BotWakeQueueTaskV1 = {
  version: 1
  kind: "bot-wake"
  messageId: string
  botUserId: string
}

export type MobilePushQueueTaskV1 = {
  version: 1
  kind: "mobile-push"
  messageId: string
  userId: string
  installationId?: string
  deferredAfterDesktopActive?: true
}

export type MobilePushDismissScope = "dm" | "server" | "all"

export type MobilePushDismissQueueTaskV1 = {
  version: 1
  kind: "mobile-push-dismiss"
  viewerUserId: string
  targetId?: string
  scope?: MobilePushDismissScope
  readThroughSeq?: number
  issuedAtMs: number
  excludeInstallationId?: string
}

export type MobileLiveStatusUrgency = "immediate" | "coalesced"

export type MobileLiveStatusQueueTaskV1 = {
  version: 1
  kind: "mobile-live-status"
  viewerUserId: string
  revision: number
  issuedAtMs: number
  urgency?: MobileLiveStatusUrgency
  excludeInstallationId?: string
}

export type AlookQueueTask =
  | BotWakeQueueTaskV1
  | MobilePushQueueTaskV1
  | MobilePushDismissQueueTaskV1
  | MobileLiveStatusQueueTaskV1

export function queueTaskIdentity(task: AlookQueueTask): string {
  if (task.kind === "mobile-push-dismiss") {
    return JSON.stringify([
      task.kind,
      task.viewerUserId,
      task.targetId ?? null,
      task.scope ?? null,
      task.readThroughSeq ?? null,
      task.issuedAtMs,
      task.excludeInstallationId ?? null,
    ])
  }
  if (task.kind === "mobile-live-status") {
    return JSON.stringify([
      task.kind,
      task.viewerUserId,
      task.revision,
      task.issuedAtMs,
      task.urgency ?? null,
      task.excludeInstallationId ?? null,
    ])
  }
  return JSON.stringify([
    task.kind,
    task.messageId,
    task.kind === "bot-wake" ? task.botUserId : task.userId,
    task.kind === "mobile-push" ? task.installationId : null,
  ])
}

export type QueueTaskRejectReason =
  | "malformed"
  | "unsupported_version"
  | "unknown_kind"

export type QueueTaskParseResult =
  | { ok: true; source: "v1"; task: AlookQueueTask }
  | { ok: false; reason: QueueTaskRejectReason }

export type QueueTaskBatchParseResult =
  | { ok: true; tasks: AlookQueueTask[] }
  | { ok: false; reason: QueueTaskRejectReason; itemIndex: number | null }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actualKeys = Object.keys(value)
  return actualKeys.length === keys.length && keys.every((key) => hasOwn(value, key))
}

function isNonEmptyId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

function isDismissScope(value: unknown): value is MobilePushDismissScope {
  return value === "dm" || value === "server" || value === "all"
}

function isLiveStatusUrgency(value: unknown): value is MobileLiveStatusUrgency {
  return value === "immediate" || value === "coalesced"
}

export function parseQueueTask(value: unknown): QueueTaskParseResult {
  if (!isRecord(value)) return { ok: false, reason: "malformed" }

  if (!hasOwn(value, "version") || typeof value.version !== "number") {
    return { ok: false, reason: "malformed" }
  }
  if (value.version !== 1) return { ok: false, reason: "unsupported_version" }
  if (!hasOwn(value, "kind") || typeof value.kind !== "string") {
    return { ok: false, reason: "malformed" }
  }

  if (value.kind === "bot-wake") {
    if (
      !hasExactKeys(value, ["version", "kind", "messageId", "botUserId"])
      || !isNonEmptyId(value.messageId)
      || !isNonEmptyId(value.botUserId)
    ) {
      return { ok: false, reason: "malformed" }
    }

    return {
      ok: true,
      source: "v1",
      task: {
        version: 1,
        kind: "bot-wake",
        messageId: value.messageId,
        botUserId: value.botUserId,
      },
    }
  }

  if (value.kind === "mobile-push") {
    const expectedKeys = [
      "version",
      "kind",
      "messageId",
      "userId",
      ...(hasOwn(value, "installationId") ? ["installationId"] : []),
      ...(hasOwn(value, "deferredAfterDesktopActive") ? ["deferredAfterDesktopActive"] : []),
    ]
    if (
      !hasExactKeys(value, expectedKeys)
      || (hasOwn(value, "installationId") && !isNonEmptyId(value.installationId))
      || (hasOwn(value, "deferredAfterDesktopActive") && value.deferredAfterDesktopActive !== true)
      || !isNonEmptyId(value.messageId)
      || !isNonEmptyId(value.userId)
    ) {
      return { ok: false, reason: "malformed" }
    }
    return {
      ok: true,
      source: "v1",
      task: {
        version: 1,
        kind: "mobile-push",
        messageId: value.messageId,
        userId: value.userId,
        ...(typeof value.installationId === "string" ? { installationId: value.installationId } : {}),
        ...(value.deferredAfterDesktopActive === true ? { deferredAfterDesktopActive: true as const } : {}),
      },
    }
  }

  if (value.kind === "mobile-push-dismiss") {
    const hasTarget = hasOwn(value, "targetId")
    const hasScope = hasOwn(value, "scope")
    const hasSeq = hasOwn(value, "readThroughSeq")
    const hasExclude = hasOwn(value, "excludeInstallationId")
    const expectedKeys = [
      "version",
      "kind",
      "viewerUserId",
      "issuedAtMs",
      ...(hasTarget ? ["targetId"] : []),
      ...(hasScope ? ["scope"] : []),
      ...(hasSeq ? ["readThroughSeq"] : []),
      ...(hasExclude ? ["excludeInstallationId"] : []),
    ]
    if (
      !hasExactKeys(value, expectedKeys)
      || !isNonEmptyId(value.viewerUserId)
      || !isPositiveSafeInt(value.issuedAtMs)
      || (!hasTarget && !hasScope)
      || (hasTarget && !isNonEmptyId(value.targetId))
      || (hasScope && !isDismissScope(value.scope))
      || (hasSeq && (!hasTarget || !isPositiveSafeInt(value.readThroughSeq)))
      || (hasExclude && !isNonEmptyId(value.excludeInstallationId))
    ) {
      return { ok: false, reason: "malformed" }
    }
    return {
      ok: true,
      source: "v1",
      task: {
        version: 1,
        kind: "mobile-push-dismiss",
        viewerUserId: value.viewerUserId,
        issuedAtMs: value.issuedAtMs,
        ...(hasTarget ? { targetId: value.targetId as string } : {}),
        ...(hasScope ? { scope: value.scope as MobilePushDismissScope } : {}),
        ...(hasSeq ? { readThroughSeq: value.readThroughSeq as number } : {}),
        ...(hasExclude ? { excludeInstallationId: value.excludeInstallationId as string } : {}),
      },
    }
  }

  if (value.kind === "mobile-live-status") {
    const hasUrgency = hasOwn(value, "urgency")
    const hasExclude = hasOwn(value, "excludeInstallationId")
    const expectedKeys = [
      "version",
      "kind",
      "viewerUserId",
      "revision",
      "issuedAtMs",
      ...(hasUrgency ? ["urgency"] : []),
      ...(hasExclude ? ["excludeInstallationId"] : []),
    ]
    if (
      !hasExactKeys(value, expectedKeys)
      || !isNonEmptyId(value.viewerUserId)
      || !isPositiveSafeInt(value.revision)
      || !isPositiveSafeInt(value.issuedAtMs)
      || (hasUrgency && !isLiveStatusUrgency(value.urgency))
      || (hasExclude && !isNonEmptyId(value.excludeInstallationId))
    ) {
      return { ok: false, reason: "malformed" }
    }
    return {
      ok: true,
      source: "v1",
      task: {
        version: 1,
        kind: "mobile-live-status",
        viewerUserId: value.viewerUserId,
        revision: value.revision,
        issuedAtMs: value.issuedAtMs,
        ...(hasUrgency ? { urgency: value.urgency as MobileLiveStatusUrgency } : {}),
        ...(hasExclude ? { excludeInstallationId: value.excludeInstallationId as string } : {}),
      },
    }
  }

  return { ok: false, reason: "unknown_kind" }
}

export function parseQueueTaskBatch(value: unknown): QueueTaskBatchParseResult {
  if (!Array.isArray(value)) return { ok: false, reason: "malformed", itemIndex: null }

  const tasks: AlookQueueTask[] = []
  for (let itemIndex = 0; itemIndex < value.length; itemIndex++) {
    const result = parseQueueTask(value[itemIndex])
    if (!result.ok) return { ok: false, reason: result.reason, itemIndex }
    tasks.push(result.task)
  }

  return { ok: true, tasks }
}
