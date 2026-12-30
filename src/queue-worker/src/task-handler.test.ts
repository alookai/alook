import { beforeEach, describe, expect, it, vi } from "vitest"

const { mockLogInfo, mockLogWarn } = vi.hoisted(() => ({
  mockLogInfo: vi.fn(),
  mockLogWarn: vi.fn(),
}))
vi.mock("@alook/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared")>()
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: mockLogInfo,
      warn: mockLogWarn,
      error: vi.fn(),
      child() { return this },
    }),
  }
})

import { executeQueueTask } from "./task-handler"

describe("queue task handler", () => {
  beforeEach(() => vi.clearAllMocks())

  it("preserves bot-wake dispatch semantics and lets transient failures throw", async () => {
    const dispatchWake = vi.fn(async () => ({ outcome: "attempted" as const }))
    const task = {
      version: 1 as const,
      kind: "bot-wake" as const,
      messageId: "message-1",
      botUserId: "bot-1",
    }
    await executeQueueTask({} as never, {} as Env, task, {
      dispatchWake,
      processMobilePush: vi.fn(),
    })
    expect(dispatchWake).toHaveBeenCalledWith({}, {}, {
      messageId: "message-1",
      botUserId: "bot-1",
    })

    dispatchWake.mockRejectedValueOnce(new Error("D1 unavailable"))
    await expect(executeQueueTask({} as never, {} as Env, task, {
      dispatchWake,
      processMobilePush: vi.fn(),
    })).rejects.toThrow("D1 unavailable")
  })

  it("logs a bot wake that reached a machine with no active session", async () => {
    const dispatchWake = vi.fn(async () => ({
      outcome: "attempted_nowhere" as const,
      machineId: "machine-1",
    }))
    const task = {
      version: 1 as const,
      kind: "bot-wake" as const,
      messageId: "message-1",
      botUserId: "bot-1",
    }

    await executeQueueTask({} as never, {} as Env, task, {
      dispatchWake,
      processMobilePush: vi.fn(),
    })

    expect(mockLogInfo).toHaveBeenCalledWith("bot_wake_attempted_nowhere", {
      kind: "bot-wake",
      botUserId: "bot-1",
      machineId: "machine-1",
    })
  })

  it("propagates mobile processing failures so the consumer retries", async () => {
    const processPush = vi.fn(async () => {
      throw new Error("provider unavailable")
    })
    const task = {
      version: 1 as const,
      kind: "mobile-push" as const,
      messageId: "message-1",
      userId: "user-1",
    }

    await expect(executeQueueTask({} as never, {} as Env, task, {
      dispatchWake: vi.fn(),
      processMobilePush: processPush,
    })).rejects.toThrow("provider unavailable")
    expect(mockLogWarn).toHaveBeenCalledWith("mobile_push_task_failed", {
      kind: "mobile-push",
      messageId: "message-1",
      userId: "user-1",
      errorName: "Error",
    })
  })

  it("dispatches mobile-push-dismiss tasks and propagates transient errors", async () => {
    const processMobilePushDismiss = vi.fn(async () => ({
      outcome: "processed" as const,
      attempted: 1,
      sent: 1,
      invalidated: 0,
    }))
    const task = {
      version: 1 as const,
      kind: "mobile-push-dismiss" as const,
      viewerUserId: "user-1",
      targetId: "ch-1",
      readThroughSeq: 9,
      issuedAtMs: 1_700_000_000_000,
    }

    await executeQueueTask({} as never, {} as Env, task, {
      dispatchWake: vi.fn(),
      processMobilePush: vi.fn(),
      processMobilePushDismiss,
    })
    expect(processMobilePushDismiss).toHaveBeenCalledTimes(1)
    expect(mockLogInfo).toHaveBeenCalledWith("mobile_push_dismiss_task_complete", {
      kind: "mobile-push-dismiss",
      viewerUserId: "user-1",
      targetId: "ch-1",
      scope: null,
      outcome: "processed",
      attempted: 1,
      sent: 1,
      invalidated: 0,
    })

    processMobilePushDismiss.mockRejectedValueOnce(new Error("apns unavailable"))
    await expect(executeQueueTask({} as never, {} as Env, {
      version: 1 as const,
      kind: "mobile-push-dismiss" as const,
      viewerUserId: "user-1",
      scope: "dm" as const,
      issuedAtMs: 1_700_000_000_001,
    }, {
      dispatchWake: vi.fn(),
      processMobilePush: vi.fn(),
      processMobilePushDismiss,
    })).rejects.toThrow("apns unavailable")
    expect(mockLogWarn).toHaveBeenCalledWith("mobile_push_dismiss_task_failed", {
      kind: "mobile-push-dismiss",
      viewerUserId: "user-1",
      targetId: null,
      scope: "dm",
      errorName: "Error",
    })
  })

  it("dispatches mobile-live-status tasks and propagates transient errors", async () => {
    const processMobilePush = vi.fn()
    const processMobileLiveStatus = vi.fn(async () => ({
      outcome: "processed" as const,
      phase: "active" as const,
      attempted: 2,
      sent: 2,
      skipped: 0,
      invalidated: 0,
    }))
    const task = {
      version: 1 as const,
      kind: "mobile-live-status" as const,
      viewerUserId: "user-1",
      revision: 4,
      issuedAtMs: 1_700_000_000_000,
      urgency: "immediate" as const,
    }
    await executeQueueTask({} as never, {} as Env, task, {
      dispatchWake: vi.fn(),
      processMobilePush,
      processMobileLiveStatus,
    })
    expect(processMobilePush).not.toHaveBeenCalled()
    expect(processMobileLiveStatus).toHaveBeenCalledTimes(1)
    expect(mockLogInfo).toHaveBeenCalledWith("mobile_live_status_task_complete", {
      kind: "mobile-live-status",
      viewerUserId: "user-1",
      revision: 4,
      outcome: "processed",
      phase: "active",
      attempted: 2,
      sent: 2,
      skipped: 0,
      invalidated: 0,
    })

    processMobileLiveStatus.mockRejectedValueOnce(new Error("ws-do unavailable"))
    await expect(executeQueueTask({} as never, {} as Env, task, {
      dispatchWake: vi.fn(),
      processMobilePush,
      processMobileLiveStatus,
    })).rejects.toThrow("ws-do unavailable")
    expect(mockLogWarn).toHaveBeenCalledWith("mobile_live_status_task_failed", {
      kind: "mobile-live-status",
      viewerUserId: "user-1",
      revision: 4,
      errorName: "Error",
    })
  })
})
