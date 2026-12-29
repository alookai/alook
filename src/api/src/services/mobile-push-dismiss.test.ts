import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Context } from "hono"
import type { AppEnv } from "../types"

const mockEnqueueQueueTasks = vi.hoisted(() =>
  vi.fn(async (_env: unknown, _tasks: Array<Record<string, unknown>>) => undefined),
)
const mockLogWarn = vi.hoisted(() => vi.fn())

vi.mock("./queue-producer", () => ({
  enqueueQueueTasks: mockEnqueueQueueTasks,
}))

vi.mock("@alook/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared")>()
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockLogWarn,
      error: vi.fn(),
      child() { return this },
    }),
  }
})

import {
  enqueueMobilePushDismissBestEffort,
  readExcludeInstallationId,
} from "./mobile-push-dismiss"

const VALID_ID = "123e4567-e89b-42d3-a456-426614174000"

describe("mobile-push-dismiss API service", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("parses validated installation ID from canonical or alias header and ignores invalid values", () => {
    expect(readExcludeInstallationId(new Headers({ "X-Alook-Push-Installation-Id": VALID_ID }))).toBe(VALID_ID)
    expect(readExcludeInstallationId(new Headers({ "X-Alook-Installation-Id": VALID_ID }))).toBe(VALID_ID)
    expect(readExcludeInstallationId(new Headers({ "X-Alook-Push-Installation-Id": "short" }))).toBeUndefined()
    expect(readExcludeInstallationId(new Headers({ "X-Alook-Installation-Id": "bad id with spaces" }))).toBeUndefined()
    expect(readExcludeInstallationId(new Headers())).toBeUndefined()
  })

  it("enqueues channel and scoped dismiss tasks via waitUntil without throwing on queue failures", async () => {
    const pending: Promise<unknown>[] = []
    const sendBatch = vi.fn(async () => undefined)
    const makeCtx = (headers: HeadersInit = {}, withExec = true) => ({
      env: { TASK_QUEUE: { sendBatch } },
      req: { raw: new Request("https://alook.ai/api/community/channels/ch-1/read", { headers }) },
      ...(withExec ? { executionCtx: { waitUntil: (p: Promise<unknown>) => { pending.push(p) } } } : {}),
    }) as unknown as Context<AppEnv>

    enqueueMobilePushDismissBestEffort(makeCtx({ "X-Alook-Push-Installation-Id": VALID_ID }), {
      viewerUserId: "u-1",
      targetId: "ch-1",
      readThroughSeq: 42,
    })
    enqueueMobilePushDismissBestEffort(makeCtx(), {
      viewerUserId: "u-1",
      scope: "dm",
    })
    await Promise.all(pending)

    expect(mockEnqueueQueueTasks).toHaveBeenCalledTimes(2)
    expect(mockEnqueueQueueTasks.mock.calls[0]?.[1]).toEqual([
      expect.objectContaining({
        version: 1,
        kind: "mobile-push-dismiss",
        viewerUserId: "u-1",
        targetId: "ch-1",
        readThroughSeq: 42,
        excludeInstallationId: VALID_ID,
      }),
    ])
    expect(mockEnqueueQueueTasks.mock.calls[1]?.[1]).toEqual([
      expect.objectContaining({
        version: 1,
        kind: "mobile-push-dismiss",
        viewerUserId: "u-1",
        scope: "dm",
      }),
    ])
    expect("excludeInstallationId" in (mockEnqueueQueueTasks.mock.calls[1]?.[1]?.[0] ?? {})).toBe(false)

    // Queue failure is swallowed and logged rather than breaking mark-read responses
    mockEnqueueQueueTasks.mockRejectedValueOnce(new Error("queue down"))
    enqueueMobilePushDismissBestEffort(makeCtx({}, false), {
      viewerUserId: "u-2",
      scope: "server",
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(mockLogWarn).toHaveBeenCalledWith("mobile_push_dismiss_enqueue_failed", {
      viewerUserId: "u-2",
      targetId: null,
      scope: "server",
      errorName: "Error",
    })

    // Missing TASK_QUEUE.sendBatch outside dev is a clean no-op
    mockEnqueueQueueTasks.mockClear()
    enqueueMobilePushDismissBestEffort(
      {
        env: { TASK_QUEUE: {} },
        req: { raw: new Request("https://alook.ai/api/community/channels/ch-1/read") },
      } as unknown as Context<AppEnv>,
      { viewerUserId: "u-3", scope: "all" },
    )
    expect(mockEnqueueQueueTasks).not.toHaveBeenCalled()
  })
})
