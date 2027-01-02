import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import queueWorkerPkg from "../package.json"

const mockCreateDb = vi.fn((..._args: unknown[]) => ({ database: true }))
const {
  mockLogWarn,
  mockLogError,
  mockRecordQueueDlqMessage,
  mockRecordQueueDlqMessagesBatch,
  mockCreateUnreadWakeBatchContext,
} = vi.hoisted(() => ({
  mockLogWarn: vi.fn(),
  mockLogError: vi.fn(),
  mockRecordQueueDlqMessage: vi.fn(),
  mockRecordQueueDlqMessagesBatch: vi.fn(),
  mockCreateUnreadWakeBatchContext: vi.fn(),
}))
vi.mock("@alook/shared/wake-dispatch", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/wake-dispatch")>("@alook/shared/wake-dispatch")
  return {
    ...actual,
    createUnreadWakeBatchContext: (...args: Parameters<typeof actual.createUnreadWakeBatchContext>) => {
      mockCreateUnreadWakeBatchContext(...args)
      return actual.createUnreadWakeBatchContext(...args)
    },
  }
})
vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockLogWarn,
      error: mockLogError,
      child() { return this },
    }),
  }
})
vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    createDb: (...args: unknown[]) => mockCreateDb(...args),
    queries: {
      ...actual.queries,
      reliability: {
        ...actual.queries.reliability,
        recordQueueDlqMessage: (...args: unknown[]) => mockRecordQueueDlqMessage(...args),
        recordQueueDlqMessagesBatch: (...args: unknown[]) => mockRecordQueueDlqMessagesBatch(...args),
      },
    },
  }
})

const mockExecuteQueueTask = vi.fn()
vi.mock("./task-handler", () => ({
  executeQueueTask: (...args: unknown[]) => mockExecuteQueueTask(...args),
}))

import handler from "./index"

const legacyWake = { messageId: "message-1", botUserId: "bot-1" }
const botWake = {
  version: 1 as const,
  kind: "bot-wake" as const,
  messageId: "message-1",
  botUserId: "bot-1",
}
const mobilePush = {
  version: 1 as const,
  kind: "mobile-push" as const,
  messageId: "message-1",
  userId: "user-1",
}

function makeMessage(body: unknown, attempts?: number) {
  return {
    body,
    ...(attempts !== undefined ? { attempts } : {}),
    ack: vi.fn(),
    retry: vi.fn(),
  }
}

function request(method: string, body?: unknown, headers?: Record<string, string>) {
  return new Request("http://internal/", {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

describe("queue-worker queue consumer", () => {
  const primarySession = { session: "first-primary" }
  const mockWithSession = vi.fn(() => primarySession)
  const env = { DB: { withSession: mockWithSession } } as unknown as Env

  beforeEach(() => {
    vi.clearAllMocks()
    mockExecuteQueueTask.mockResolvedValue(undefined)
    mockRecordQueueDlqMessage.mockResolvedValue({ inserted: true })
    mockRecordQueueDlqMessagesBatch.mockResolvedValue({ inserted: 3 })
  })

  it("persists exhausted DLQ messages in one batch, emits queue_dlq_exhausted, and acks", async () => {
    const validMsg = { id: "dlq-1", body: botWake, ack: vi.fn(), retry: vi.fn() }
    const circular: Record<string, unknown> = { kind: "weird" }
    circular.self = circular
    const malformedMsg = { id: "dlq-2", body: circular, ack: vi.fn(), retry: vi.fn() }
    const hugeMsg = { id: "dlq-3", body: { note: "x".repeat(20_000) }, ack: vi.fn(), retry: vi.fn() }

    await handler.queue(
      { queue: "alook-queue-dlq", messages: [validMsg, malformedMsg, hugeMsg] } as never,
      env,
    )

    expect(mockExecuteQueueTask).not.toHaveBeenCalled()
    expect(mockWithSession).toHaveBeenCalledWith("first-primary")
    expect(mockCreateDb).toHaveBeenCalledWith(primarySession)
    expect(mockRecordQueueDlqMessagesBatch).toHaveBeenCalledTimes(1)
    expect(mockRecordQueueDlqMessage).not.toHaveBeenCalled()
    const batchInputs = mockRecordQueueDlqMessagesBatch.mock.calls[0]![1] as Array<{
      id: string
      kind: string
      messageId: string
      targetId: string
      payloadJson: string
    }>
    expect(batchInputs).toHaveLength(3)
    expect(batchInputs[0]).toEqual({
      id: "dlq-1",
      kind: "bot-wake",
      messageId: "message-1",
      targetId: "bot-1",
      payloadJson: JSON.stringify(botWake),
    })
    expect(batchInputs[1]).toEqual({
      id: "dlq-2",
      kind: "weird",
      messageId: "",
      targetId: "",
      payloadJson: "[object Object]",
    })
    expect(batchInputs[2]!.payloadJson.length).toBeLessThanOrEqual(16 * 1024 + 2)
    expect(batchInputs[2]!.payloadJson.endsWith("...[truncated]")).toBe(true)
    expect(mockLogError).toHaveBeenCalledWith("queue_dlq_exhausted", {
      dlqId: "dlq-1",
      kind: "bot-wake",
      messageId: "message-1",
      targetId: "bot-1",
      persisted: true,
    })
    expect(validMsg.ack).toHaveBeenCalledTimes(1)
    expect(malformedMsg.ack).toHaveBeenCalledTimes(1)
    expect(hugeMsg.ack).toHaveBeenCalledTimes(1)
    expect(validMsg.retry).not.toHaveBeenCalled()
  })

  it("falls back to per-message DLQ persistence when batch write throws", async () => {
    mockRecordQueueDlqMessagesBatch.mockRejectedValueOnce(new Error("batch D1 error"))
    mockRecordQueueDlqMessage
      .mockResolvedValueOnce({ inserted: true })
      .mockRejectedValueOnce(new Error("single row D1 error"))
    const msg1 = { id: "dlq-fb-1", body: botWake, ack: vi.fn(), retry: vi.fn() }
    const msg2 = { id: "dlq-fb-2", body: mobilePush, ack: vi.fn(), retry: vi.fn() }

    await handler.queue({ queue: "alook-queue-dlq", messages: [msg1, msg2] } as never, env)

    expect(mockRecordQueueDlqMessagesBatch).toHaveBeenCalledTimes(1)
    expect(mockRecordQueueDlqMessage).toHaveBeenCalledTimes(2)
    expect(mockLogError).toHaveBeenCalledWith("queue_dlq_exhausted", {
      dlqId: "dlq-fb-1",
      kind: "bot-wake",
      messageId: "message-1",
      targetId: "bot-1",
      persisted: true,
    })
    expect(mockLogError).toHaveBeenCalledWith("queue_dlq_exhausted", {
      dlqId: "dlq-fb-2",
      kind: "mobile-push",
      messageId: "message-1",
      targetId: "user-1",
      persisted: false,
    })
    expect(msg1.ack).toHaveBeenCalledTimes(1)
    expect(msg2.ack).toHaveBeenCalledTimes(1)
  })

  it("still logs and acks a DLQ message if D1 persistence throws", async () => {
    mockRecordQueueDlqMessage.mockRejectedValueOnce(new Error("D1 down"))
    const msg = { id: "dlq-err", body: mobilePush, ack: vi.fn(), retry: vi.fn() }

    await handler.queue({ queue: "alook-queue-dlq", messages: [msg] } as never, env)

    expect(mockLogError).toHaveBeenCalledWith("queue_dlq_persist_failed", {
      dlqId: "dlq-err",
      kind: "mobile-push",
      messageId: "message-1",
      targetId: "user-1",
      errorName: "Error",
    })
    expect(mockLogError).toHaveBeenCalledWith("queue_dlq_exhausted", {
      dlqId: "dlq-err",
      kind: "mobile-push",
      messageId: "message-1",
      targetId: "user-1",
      persisted: false,
    })
    expect(msg.ack).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["v1 bot wake", botWake, botWake],
    ["v1 mobile push", mobilePush, mobilePush],
  ])("executes and ACKs a completed %s", async (_name, body, expected) => {
    const message = makeMessage(body)

    await handler.queue({ messages: [message] } as never, env)

    expect(mockWithSession).toHaveBeenCalledWith("first-primary")
    expect(mockCreateDb).toHaveBeenCalledWith(primarySession)
    expect(mockExecuteQueueTask).toHaveBeenCalledWith(
      { database: true },
      env,
      expected,
    )
    expect(message.ack).toHaveBeenCalledTimes(1)
    expect(message.retry).not.toHaveBeenCalled()
  })

  it.each([
    ["unversioned", legacyWake, "malformed"],
    ["malformed", { messageId: "message-1" }, "malformed"],
    ["unknown", { version: 1, kind: "email", messageId: "message-1", userId: "user-1" }, "unknown_kind"],
    ["unsupported", { version: 2, kind: "bot-wake", messageId: "message-1", botUserId: "bot-1" }, "unsupported_version"],
  ])("ACKs a %s poison task without opening D1", async (_name, body, reason) => {
    const message = makeMessage(body)

    await handler.queue({ messages: [message] } as never, env)

    expect(message.ack).toHaveBeenCalledTimes(1)
    expect(message.retry).not.toHaveBeenCalled()
    expect(mockCreateDb).not.toHaveBeenCalled()
    expect(mockExecuteQueueTask).not.toHaveBeenCalled()
    expect(mockLogWarn).toHaveBeenCalledWith("queue_task_ignored", { reason })
  })

  it.each([
    ["bot-wake", botWake],
    ["mobile-push", mobilePush],
  ])("retries a thrown %s failure by five seconds with a task-agnostic log event", async (kind, body) => {
    mockExecuteQueueTask.mockRejectedValueOnce(new Error("D1 unavailable"))
    const message = makeMessage(body)

    await handler.queue({ messages: [message] } as never, env)

    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 5 })
    expect(message.ack).not.toHaveBeenCalled()
    expect(mockLogWarn).toHaveBeenCalledWith("queue_task_failed_retrying", {
      kind,
      messageId: body.messageId,
      errorName: "Error",
    })
  })

  it("applies bounded exponential retry backoff (5s -> 15s -> 45s -> 60s) across attempts", async () => {
    mockExecuteQueueTask.mockRejectedValue(new Error("transient deploy skew"))
    const liveTask = {
      version: 1 as const,
      kind: "mobile-live-status" as const,
      viewerUserId: "user-1",
      revision: 5663,
      issuedAtMs: 1_700_000_000_000,
    }
    const messages = [1, 2, 3, 4].map((attempts) => makeMessage(liveTask, attempts))

    await handler.queue({ messages } as never, env)

    expect(messages.map((m) => m.retry.mock.calls[0]?.[0])).toEqual([
      { delaySeconds: 5 },
      { delaySeconds: 15 },
      { delaySeconds: 45 },
      { delaySeconds: 60 },
    ])
  })

  it("keeps per-message ACK/retry isolated within one batch", async () => {
    mockExecuteQueueTask
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce(undefined)
    const messages = [
      makeMessage(botWake),
      makeMessage({ ...botWake, botUserId: "bot-2" }),
      makeMessage(mobilePush),
    ]

    await handler.queue({ messages } as never, env)

    expect(messages[0]!.ack).toHaveBeenCalledTimes(1)
    expect(messages[1]!.retry).toHaveBeenCalledWith({ delaySeconds: 5 })
    expect(messages[2]!.ack).toHaveBeenCalledTimes(1)
  })

  it("threads ctx.waitUntil into executeQueueTask when ExecutionContext is provided", async () => {
    const waitUntil = vi.fn()
    const message = makeMessage(botWake)

    await handler.queue({ messages: [message] } as never, env, { waitUntil } as never)

    expect(mockExecuteQueueTask).toHaveBeenCalledWith(
      { database: true },
      env,
      botWake,
      undefined,
      { waitUntil: expect.any(Function) },
    )
    const passedWaitUntil = mockExecuteQueueTask.mock.calls[0]![4].waitUntil as (p: Promise<unknown>) => void
    const bg = Promise.resolve()
    passedWaitUntil(bg)
    expect(waitUntil).toHaveBeenCalledWith(bg)
  })

  it("caps batch concurrency at six and prioritizes bot-wake ahead of mobile-push", async () => {
    let inFlight = 0
    let maxInFlight = 0
    const startedKinds: string[] = []
    const startedIds: string[] = []
    const releases: Array<() => void> = []

    mockExecuteQueueTask.mockImplementation(async (_db, _env, task) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      startedKinds.push(task.kind)
      startedIds.push(task.kind === "bot-wake" ? task.botUserId : task.userId)
      await new Promise<void>((resolve) => {
        releases.push(() => {
          inFlight -= 1
          resolve()
        })
      })
    })

    const messages = [
      ...Array.from({ length: 8 }, (_, index) => makeMessage({ ...mobilePush, userId: `user-${index}` })),
      ...Array.from({ length: 4 }, (_, index) => makeMessage({ ...botWake, botUserId: `bot-${index}` })),
    ]

    const runPromise = handler.queue({ messages } as never, env)
    await vi.waitFor(() => expect(releases).toHaveLength(6))

    expect(maxInFlight).toBe(6)
    expect(startedKinds).toEqual([
      "bot-wake",
      "bot-wake",
      "bot-wake",
      "bot-wake",
      "mobile-push",
      "mobile-push",
    ])
    expect(startedIds).toEqual(["bot-0", "bot-1", "bot-2", "bot-3", "user-0", "user-1"])

    while (releases.length > 0 || startedKinds.length < messages.length) {
      const release = releases.shift()
      if (release) {
        release()
        await Promise.resolve()
      } else {
        await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0))
      }
    }
    await runPromise

    expect(maxInFlight).toBe(6)
    expect(startedKinds).toHaveLength(messages.length)
    for (const msg of messages) {
      expect(msg.ack).toHaveBeenCalledTimes(1)
      expect(msg.retry).not.toHaveBeenCalled()
    }
  })

  it("shares one mobilePushBatchContext across distinct messageIds in a multi-push batch", async () => {
    const waitUntil = vi.fn()
    const messages = [
      makeMessage({ ...mobilePush, messageId: "msg-p1", userId: "user-1" }),
      makeMessage({ ...mobilePush, messageId: "msg-p2", userId: "user-2" }),
    ]

    await handler.queue({ messages } as never, env, { waitUntil } as never)

    const pushCalls = mockExecuteQueueTask.mock.calls.filter((c) => c[2]?.kind === "mobile-push")
    expect(pushCalls).toHaveLength(2)
    expect(pushCalls[0]![4]?.mobilePushBatchContext).toBeDefined()
    expect(pushCalls[0]![4]?.mobilePushBatchContext).toBe(pushCalls[1]![4]?.mobilePushBatchContext)
  })
})

describe("queue-worker development HTTP entrypoint", () => {
  const primarySession = { session: "first-primary" }
  const mockWithSession = vi.fn(() => primarySession)
  const env = { DB: { withSession: mockWithSession }, NODE_ENV: "development" } as unknown as Env

  beforeEach(() => {
    vi.clearAllMocks()
    mockExecuteQueueTask.mockResolvedValue(undefined)
  })

  afterEach(() => vi.useRealTimers())

  it("accepts mixed current versioned tasks", async () => {
    const response = await handler.fetch!(request("POST", [botWake, mobilePush]), env)

    expect(response.status).toBe(202)
    expect(mockWithSession).toHaveBeenCalledWith("first-primary")
    expect(mockCreateDb).toHaveBeenCalledWith(primarySession)
    expect(mockExecuteQueueTask.mock.calls.map((call) => call[2])).toEqual([
      botWake,
      mobilePush,
    ])
  })

  it("deduplicates only the same kind/message/recipient tuple", async () => {
    const response = await handler.fetch!(request("POST", [
      botWake,
      botWake,
      mobilePush,
      { ...mobilePush, userId: "user-2" },
    ]), env)

    expect(response.status).toBe(202)
    expect(mockExecuteQueueTask).toHaveBeenCalledTimes(3)
  })

  it("keeps separate installation deliveries while deduplicating repeated installation tasks", async () => {
    const first = { ...mobilePush, installationId: "first-installation" }
    const second = { ...mobilePush, installationId: "second-installation" }
    const response = await handler.fetch!(request("POST", [first, second, first]), env)
    expect(response.status).toBe(202)
    expect(mockExecuteQueueTask.mock.calls.map((call) => call[2])).toEqual([first, second])
  })

  it.each([
    ["non-array", legacyWake],
    ["unversioned item", [botWake, legacyWake]],
    ["malformed item", [botWake, { messageId: "message-2" }]],
    ["unknown item", [botWake, { version: 1, kind: "email", messageId: "message-2", userId: "user-2" }]],
  ])("rejects a %s body before D1", async (_name, body) => {
    const response = await handler.fetch!(request("POST", body), env)
    expect(response.status).toBe(400)
    expect(mockCreateDb).not.toHaveBeenCalled()
    expect(mockExecuteQueueTask).not.toHaveBeenCalled()
  })

  it("retries only a failing task and returns its normalized stable key after exhaustion", async () => {
    vi.useFakeTimers()
    mockExecuteQueueTask.mockImplementation(async (_db, _env, task) => {
      if (task.kind === "bot-wake" && task.botUserId === "bot-1") {
        throw new Error("transient")
      }
    })

    const responsePromise = handler.fetch!(request("POST", [botWake, mobilePush]), env)
    await vi.runAllTimersAsync()
    const response = await responsePromise

    expect(response.status).toBe(207)
    await expect(response.json()).resolves.toEqual({ failed: [botWake] })
    expect(mockExecuteQueueTask.mock.calls.filter((call) => call[2].kind === "bot-wake")).toHaveLength(3)
    expect(mockExecuteQueueTask.mock.calls.filter((call) => call[2].kind === "mobile-push")).toHaveLength(1)
    expect(mockLogWarn).toHaveBeenCalledWith("dev_http_queue_task_retrying", expect.objectContaining({
      attempt: 1,
      delayMs: 25,
    }))
    expect(mockLogWarn).toHaveBeenCalledWith("dev_http_queue_task_retrying", expect.objectContaining({
      attempt: 2,
      delayMs: 100,
    }))
    expect(mockLogWarn).toHaveBeenCalledWith("dev_http_queue_task_exhausted", expect.objectContaining({
      attempts: 3,
    }))
  })

  it.each([
    [1, []],
    [2, [25]],
    [3, [25, 100]],
  ])("succeeds on attempt %i after only the expected waits", async (successAttempt, delays) => {
    vi.useFakeTimers()
    let attempt = 0
    mockExecuteQueueTask.mockImplementation(async () => {
      attempt += 1
      if (attempt < successAttempt) throw new Error("transient")
    })

    const responsePromise = handler.fetch!(request("POST", [botWake]), env)
    await vi.runAllTimersAsync()
    const response = await responsePromise

    expect(response.status).toBe(202)
    expect(mockExecuteQueueTask).toHaveBeenCalledTimes(successAttempt)
    expect(mockLogWarn.mock.calls
      .filter(([event]) => event === "dev_http_queue_task_retrying")
      .map(([, details]) => details.delayMs)).toEqual(delays)
    expect(mockLogWarn).not.toHaveBeenCalledWith(
      "dev_http_queue_task_exhausted",
      expect.anything(),
    )
  })

  it("serves health and rejects invalid methods or JSON", async () => {
    await expect((await handler.fetch!(new Request("http://internal/health"), env)).json())
      .resolves.toEqual({ status: "ok" })
    expect((await handler.fetch!(request("GET"), env)).status).toBe(405)
    expect((await handler.fetch!(new Request("http://internal/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not-json",
    }), env)).status).toBe(400)
  })

  it("enforces prod 404 guard, internal HTTP guard wiring, and payload caps", async () => {
    for (const nonDevEnv of [
      { DB: { withSession: mockWithSession }, NODE_ENV: "production" },
      { DB: { withSession: mockWithSession } },
      { DB: { withSession: mockWithSession }, NODE_ENV: "development", ENVIRONMENT: "production" },
    ] as unknown as Env[]) {
      expect((await handler.fetch!(new Request("http://internal/health"), nonDevEnv)).status).toBe(200)
      expect((await handler.fetch!(request("POST", [botWake]), nonDevEnv)).status).toBe(404)
      expect((await handler.fetch!(new Request("http://internal/deliver", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify([botWake]),
      }), nonDevEnv)).status).toBe(404)
    }

    const tokenEnv = {
      DB: { withSession: mockWithSession },
      NODE_ENV: "development",
      ALOOK_INTERNAL_TOKEN: "queue-secret",
    } as unknown as Env
    const auth = { Authorization: "Bearer queue-secret" }

    expect((await handler.fetch!(request("POST", [botWake], { Origin: "https://evil.example", ...auth }), tokenEnv)).status).toBe(403)
    expect((await handler.fetch!(request("POST", [botWake], { "Content-Type": "text/plain", ...auth }), tokenEnv)).status).toBe(415)
    expect((await handler.fetch!(request("POST", [botWake]), tokenEnv)).status).toBe(401)
    expect((await handler.fetch!(request("POST", [{ ...botWake, messageId: "m".repeat(520 * 1024) }], auth), tokenEnv)).status).toBe(413)
    expect((await handler.fetch!(request("POST", Array.from({ length: 101 }, (_, idx) => ({ ...botWake, botUserId: `bot-${idx}` })), auth), tokenEnv)).status).toBe(400)
    expect(mockExecuteQueueTask).not.toHaveBeenCalled()

    expect((await handler.fetch!(request("POST", [botWake], auth), tokenEnv)).status).toBe(202)
    expect(mockExecuteQueueTask).toHaveBeenCalledTimes(1)
  })

  it("propagates ALOOK_INTERNAL_TOKEN on WS_DO_WORKER.fetch for both queue() and dev fetch() (P0-2)", async () => {
    const { guardInternalWorkerHttpRequest } = await import("@alook/shared")
    const wsDoFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init)
      const blocked = await guardInternalWorkerHttpRequest(req, {
        internalToken: "shared-internal-secret",
        requireJson: true,
      })
      if (blocked) return blocked
      return Response.json({ sent: 1 })
    })
    const authedEnv = {
      DB: { withSession: mockWithSession },
      NODE_ENV: "development",
      ALOOK_INTERNAL_TOKEN: "shared-internal-secret",
      WS_DO_WORKER: { fetch: wsDoFetch },
    } as unknown as Env

    mockExecuteQueueTask.mockImplementation(async (_db, passedEnv) => {
      const res = await (passedEnv as Env).WS_DO_WORKER.fetch("http://internal/internal/broadcast-bot-audit-event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ok: true }),
      })
      expect(res.status).toBe(200)
    })

    const msg = makeMessage(botWake)
    await handler.queue({ messages: [msg] } as never, authedEnv)
    expect(msg.ack).toHaveBeenCalledTimes(1)

    const httpRes = await handler.fetch!(
      request("POST", [botWake], { Authorization: "Bearer shared-internal-secret" }),
      authedEnv,
    )
    expect(httpRes.status).toBe(202)
    expect(wsDoFetch).toHaveBeenCalledTimes(2)
    for (const call of wsDoFetch.mock.calls) {
      const headers = new Headers((call[1] as RequestInit | undefined)?.headers)
      expect(headers.get("Authorization")).toBe("Bearer shared-internal-secret")
    }
  })

  it("caps dev HTTP batch execution concurrency at six", async () => {
    let inFlight = 0
    let maxInFlight = 0
    const releases: Array<() => void> = []

    mockExecuteQueueTask.mockImplementation(async () => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise<void>((resolve) => {
        releases.push(() => {
          inFlight -= 1
          resolve()
        })
      })
    })

    const tasks = Array.from({ length: 10 }, (_, index) => ({ ...botWake, botUserId: `bot-${index}` }))
    const responsePromise = handler.fetch!(request("POST", tasks), env)
    await vi.waitFor(() => expect(releases).toHaveLength(6))
    expect(maxInFlight).toBe(6)

    while (releases.length > 0 || mockExecuteQueueTask.mock.calls.length < tasks.length) {
      const release = releases.shift()
      if (release) {
        release()
        await Promise.resolve()
      } else {
        await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0))
      }
    }

    const response = await responsePromise
    expect(response.status).toBe(202)
    expect(maxInFlight).toBe(6)
    expect(mockExecuteQueueTask).toHaveBeenCalledTimes(10)
  })

  it("A2: routes staging DLQ queue name (alook-queue-staging-dlq) to DLQ persistence without executing", async () => {
    const dlqMsg = { id: "staging-dlq-1", body: mobilePush, ack: vi.fn(), retry: vi.fn() }
    await handler.queue(
      { queue: "alook-queue-staging-dlq", messages: [dlqMsg] } as never,
      env,
    )
    expect(mockExecuteQueueTask).not.toHaveBeenCalled()
    expect(mockRecordQueueDlqMessage).toHaveBeenCalledTimes(1)
    expect(dlqMsg.ack).toHaveBeenCalledTimes(1)
  })

  it("A2: shares a mobilePushBatchContext for repeated messageIds while isolating per-message retry/ack", async () => {
    const msgA = makeMessage({ ...mobilePush, userId: "user-a" })
    const msgB = makeMessage({ ...mobilePush, userId: "user-b" })
    mockExecuteQueueTask.mockImplementation(async (_db, _env, task) => {
      if (task.userId === "user-b") throw new Error("provider 503")
    })

    await handler.queue(
      { queue: "alook-queue", messages: [msgA, msgB] } as never,
      env,
    )

    expect(mockExecuteQueueTask).toHaveBeenCalledTimes(2)
    const ctxA = mockExecuteQueueTask.mock.calls[0]?.[4]?.mobilePushBatchContext
    const ctxB = mockExecuteQueueTask.mock.calls[1]?.[4]?.mobilePushBatchContext
    expect(ctxA).toBeDefined()
    expect(ctxA).toBe(ctxB)
    expect(msgA.ack).toHaveBeenCalledTimes(1)
    expect(msgA.retry).not.toHaveBeenCalled()
    expect(msgB.retry).toHaveBeenCalledTimes(1)
    expect(msgB.ack).not.toHaveBeenCalled()
  })

  it("shares a botWakeBatchContext across shared and distinct bot-wake messages while isolating per-message retry/ack", async () => {
    const msgA = makeMessage({ ...botWake, messageId: "msg-shared", botUserId: "bot-a" })
    const msgB = makeMessage({ ...botWake, messageId: "msg-shared", botUserId: "bot-b" })
    const msgSolo = makeMessage({ ...botWake, messageId: "msg-solo", botUserId: "bot-c" })
    mockExecuteQueueTask.mockImplementation(async (_db, _env, task) => {
      if (task.botUserId === "bot-b") throw new Error("machine_2 offline 503")
    })

    await handler.queue(
      { queue: "alook-queue", messages: [msgA, msgB, msgSolo] } as never,
      env,
    )

    expect(mockExecuteQueueTask).toHaveBeenCalledTimes(3)
    const ctxA = mockExecuteQueueTask.mock.calls[0]?.[4]?.botWakeBatchContext
    const ctxB = mockExecuteQueueTask.mock.calls[1]?.[4]?.botWakeBatchContext
    const ctxSolo = mockExecuteQueueTask.mock.calls[2]?.[4]?.botWakeBatchContext
    expect(ctxA).toBeDefined()
    expect(ctxA).toBe(ctxB)
    expect(ctxSolo).toBe(ctxA)
    expect(mockCreateUnreadWakeBatchContext).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.arrayContaining([
        expect.objectContaining({ messageId: "msg-shared", botUserId: "bot-a" }),
        expect.objectContaining({ messageId: "msg-solo", botUserId: "bot-c" }),
      ]),
      expect.objectContaining({ coalesceByMachine: true }),
    )
    expect(msgA.ack).toHaveBeenCalledTimes(1)
    expect(msgA.retry).not.toHaveBeenCalled()
    expect(msgB.retry).toHaveBeenCalledTimes(1)
    expect(msgB.ack).not.toHaveBeenCalled()
    expect(msgSolo.ack).toHaveBeenCalledTimes(1)
    expect(msgSolo.retry).not.toHaveBeenCalled()
  })

  it("isolates unserializable DLQ message bodies so sibling DLQ entries still persist and ack", async () => {
    const nullProto = Object.create(null) as Record<string, unknown>
    nullProto.self = nullProto // circular + null-prototype makes both JSON.stringify and String() throw
    const badMsg = { id: "dlq-bad", body: nullProto, ack: vi.fn(), retry: vi.fn() }
    const goodMsg = { id: "dlq-good", body: mobilePush, ack: vi.fn(), retry: vi.fn() }

    await handler.queue(
      { queue: "alook-queue-dlq", messages: [badMsg, goodMsg] } as never,
      env,
    )

    expect(mockRecordQueueDlqMessagesBatch).toHaveBeenCalledTimes(1)
    expect(mockRecordQueueDlqMessagesBatch.mock.calls[0]![1]).toHaveLength(2)
    expect(badMsg.ack).toHaveBeenCalledTimes(1)
    expect(goodMsg.ack).toHaveBeenCalledTimes(1)
  })

  it("records queue.consume (ok and retry) and queue.dlq_exhausted WAE operation events", async () => {
    const writeDataPoint = vi.fn()
    const analyticsEnv = { ...env, ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset }
    const okMsg = makeMessage(botWake)
    const errMsg = makeMessage(mobilePush)
    mockExecuteQueueTask.mockImplementation(async (_db, _env, task) => {
      if (task.kind === "mobile-push") throw new Error("apns 503")
    })

    await handler.queue({ queue: "alook-queue", messages: [okMsg, errMsg] } as never, analyticsEnv)
    await handler.queue(
      { queue: "alook-queue-dlq", messages: [makeMessage(mobilePush), makeMessage({ kind: "___123___" })] } as never,
      analyticsEnv,
    )

    expect(writeDataPoint.mock.calls.map((c) => [c[0].blobs[1], c[0].blobs[2], c[0].blobs[5], c[0].blobs[6], c[0].blobs[8], c[0].blobs[9]])).toEqual([
      ["queue.consume", "", queueWorkerPkg.version, "bot_wake", "ok", ""],
      ["queue.consume", "user-1", queueWorkerPkg.version, "mobile_push", "error", "retry"],
      ["queue.dlq_exhausted", "", queueWorkerPkg.version, "mobile_push", "error", "dlq_exhausted"],
      ["queue.dlq_exhausted", "", queueWorkerPkg.version, "unknown", "error", "dlq_exhausted"],
    ])
  })

  it("handles mobile-push-dismiss batches with coalesced context, analytics, DLQ fields, and dev HTTP retries", async () => {
    const writeDataPoint = vi.fn()
    const analyticsEnv = { ...env, ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset }
    const dismissA = {
      version: 1 as const,
      kind: "mobile-push-dismiss" as const,
      viewerUserId: "user-1",
      targetId: "ch-1",
      readThroughSeq: 12,
      issuedAtMs: 1_700_000_000_000,
    }
    const dismissB = {
      version: 1 as const,
      kind: "mobile-push-dismiss" as const,
      viewerUserId: "user-1",
      scope: "dm" as const,
      issuedAtMs: 1_700_000_000_001,
    }
    const okMsg = makeMessage(dismissA)
    const errMsg = makeMessage(dismissB)
    mockExecuteQueueTask.mockImplementation(async (_db, _env, task) => {
      if (task.kind === "mobile-push-dismiss" && task.scope === "dm") throw new Error("apns down")
    })

    await handler.queue({ queue: "alook-queue", messages: [okMsg, errMsg] } as never, analyticsEnv)
    expect(okMsg.ack).toHaveBeenCalledTimes(1)
    expect(errMsg.retry).toHaveBeenCalledTimes(1)
    const firstOpts = mockExecuteQueueTask.mock.calls[0]?.[4] as { mobilePushDismissBatchContext?: unknown }
    expect(firstOpts?.mobilePushDismissBatchContext).toBeDefined()

    const dlqMsg = makeMessage(dismissA)
    await handler.queue({ queue: "alook-queue-dlq", messages: [dlqMsg] } as never, analyticsEnv)
    expect(dlqMsg.ack).toHaveBeenCalledTimes(1)
    expect(mockRecordQueueDlqMessage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      id: expect.any(String),
      kind: "mobile-push-dismiss",
      messageId: "ch-1",
      targetId: "user-1",
    }))
    expect(writeDataPoint.mock.calls.slice(0, 2).map((c) => [c[0].blobs[2], c[0].blobs[6], c[0].blobs[8]])).toEqual([
      ["user-1", "mobile_push_dismiss", "ok"],
      ["user-1", "mobile_push_dismiss", "error"],
    ])
  })

  it("routes mobile-live-status queue batches, DLQ extraction, and analytics surface cleanly", async () => {
    const writeDataPoint = vi.fn()
    const analyticsEnv = { ...env, ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset }
    const liveTask = {
      version: 1 as const,
      kind: "mobile-live-status" as const,
      viewerUserId: "user-9",
      revision: 11,
      issuedAtMs: 1_700_000_000_000,
      urgency: "immediate" as const,
    }
    const okMsg = makeMessage(liveTask)
    mockExecuteQueueTask.mockResolvedValueOnce(undefined)

    await handler.queue({ queue: "alook-queue", messages: [okMsg] } as never, analyticsEnv)
    expect(okMsg.ack).toHaveBeenCalledTimes(1)
    const liveOpts = mockExecuteQueueTask.mock.calls[0]?.[4] as { mobileLiveStatusBatchContext?: unknown }
    expect(liveOpts?.mobileLiveStatusBatchContext).toBeDefined()
    expect(writeDataPoint.mock.calls[0]?.[0].blobs[2]).toBe("user-9")
    expect(writeDataPoint.mock.calls[0]?.[0].blobs[6]).toBe("mobile_live_status")
    expect(writeDataPoint.mock.calls[0]?.[0].blobs[8]).toBe("ok")

    const dlqMsg = makeMessage(liveTask)
    await handler.queue({ queue: "alook-queue-dlq", messages: [dlqMsg] } as never, analyticsEnv)
    expect(dlqMsg.ack).toHaveBeenCalledTimes(1)
    expect(mockRecordQueueDlqMessage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      kind: "mobile-live-status",
      messageId: "11",
      targetId: "user-9",
    }))
  })

  it("isolates bot-wake batches from Secrets Store failures and resolves mobile-* secrets fail-closed", async () => {
    const encGet = vi.fn(async () => "store-enc-key")
    const mediaGet = vi.fn(async () => "store-media-key")
    const baseStoreEnv = {
      ...env,
      NODE_ENV: undefined,
      ENVIRONMENT: undefined,
      ENCRYPTION_KEY: "legacy-enc",
      MEDIA_SIGNING_SECRET: "legacy-media",
      ENCRYPTION_KEY_STORE: { get: encGet },
      MEDIA_SIGNING_SECRET_STORE: { get: mediaGet },
    } as unknown as Env

    // 1. Pure bot-wake batch never touches Secrets Store
    const wakeOnlyMsg = makeMessage(botWake)
    await handler.queue({ queue: "alook-queue", messages: [wakeOnlyMsg] } as never, baseStoreEnv)
    expect(wakeOnlyMsg.ack).toHaveBeenCalledTimes(1)
    expect(encGet).not.toHaveBeenCalled()
    expect(mediaGet).not.toHaveBeenCalled()

    // 2. mobile-push resolves both stores and overrides legacy plaintext
    const pushMsg = makeMessage(mobilePush)
    await handler.queue({ queue: "alook-queue", messages: [pushMsg] } as never, baseStoreEnv)
    expect(pushMsg.ack).toHaveBeenCalledTimes(1)
    const pushExecEnv = mockExecuteQueueTask.mock.calls.at(-1)?.[1] as Env
    expect(pushExecEnv.ENCRYPTION_KEY).toBe("store-enc-key")
    expect(pushExecEnv.MEDIA_SIGNING_SECRET).toBe("store-media-key")

    // 3. Mixed batch with failing ENCRYPTION_KEY_STORE: bot-wake still ACKs, mobile-push fails closed (retry)
    const writeDataPoint = vi.fn()
    const failingStoreEnv = {
      ...baseStoreEnv,
      ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
      ENCRYPTION_KEY_STORE: {
        get: vi.fn(async () => {
          throw new Error("2058cd966d2745b99f5473c12b4b587b raw-secret-leak")
        }),
      },
    } as unknown as Env
    const mixedWake = makeMessage(botWake)
    const mixedPush = makeMessage(mobilePush)
    await handler.queue(
      { queue: "alook-queue", messages: [mixedWake, mixedPush] } as never,
      failingStoreEnv,
    )
    expect(mixedWake.ack).toHaveBeenCalledTimes(1)
    expect(mixedPush.ack).not.toHaveBeenCalled()
    expect(mixedPush.retry).toHaveBeenCalledWith({ delaySeconds: 5 })
    expect(mockLogError).toHaveBeenCalledWith("queue_secret_resolution_failed", {
      binding: "ENCRYPTION_KEY_STORE",
      reason: "read_failed",
    })
    const secretQueueCalls = writeDataPoint.mock.calls
      .map((call) => call[0] as { blobs: string[]; doubles: number[] })
      .filter((dp) => dp.blobs[1] === "queue.consume" && dp.blobs[8] === "error")
    expect(secretQueueCalls).toHaveLength(1)
    expect(secretQueueCalls[0]!.blobs[6]).toBe("mobile_push")
    expect(secretQueueCalls[0]!.blobs[7]).toBe("encryption_key_store")
    expect(secretQueueCalls[0]!.blobs[9]).toBe("secret_read_failed")
    expect(secretQueueCalls[0]!.doubles[0]).toBeGreaterThanOrEqual(0)

    // 3b. Empty value & missing binding emit granular secret_empty_value / secret_binding_missing
    writeDataPoint.mockClear()
    const emptyMsg = makeMessage(mobilePush)
    await handler.queue(
      { queue: "alook-queue", messages: [emptyMsg] } as never,
      {
        ...failingStoreEnv,
        ENCRYPTION_KEY_STORE: { get: vi.fn(async () => "   ") },
      } as unknown as Env,
    )
    const emptyCall = writeDataPoint.mock.calls[0]![0] as { blobs: string[] }
    expect(emptyCall.blobs[7]).toBe("encryption_key_store")
    expect(emptyCall.blobs[9]).toBe("secret_empty_value")

    writeDataPoint.mockClear()
    const missingMsg = makeMessage(mobilePush)
    await handler.queue(
      { queue: "alook-queue", messages: [missingMsg] } as never,
      {
        ...baseStoreEnv,
        ENVIRONMENT: "production",
        ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
        MEDIA_SIGNING_SECRET_STORE: undefined,
      } as unknown as Env,
    )
    const missingCall = writeDataPoint.mock.calls[0]![0] as { blobs: string[] }
    expect(missingCall.blobs[7]).toBe("media_signing_secret_store")
    expect(missingCall.blobs[9]).toBe("secret_binding_missing")

    // 4. Dev-only HTTP fetch falls back to .dev.vars plaintext when NODE_ENV=development
    const devEnv = {
      ...failingStoreEnv,
      NODE_ENV: "development",
      ALOOK_INTERNAL_TOKEN: "dev-internal-token",
    } as unknown as Env
    const devRes = await handler.fetch(
      request("POST", [mobilePush], { Authorization: "Bearer dev-internal-token" }),
      devEnv,
    )
    expect(devRes.status).toBe(202)
    const devExecEnv = mockExecuteQueueTask.mock.calls.at(-1)?.[1] as Env
    expect(devExecEnv.ENCRYPTION_KEY).toBe("legacy-enc")

    // 5. Dev HTTP fetch catches SecretResolutionError -> 503 + no-store + worker.secret_resolve WAE
    writeDataPoint.mockClear()
    mockLogError.mockClear()
    let envChecks = 0
    const strictDevFailEnv = {
      ...devEnv,
      ENVIRONMENT: undefined,
      ENCRYPTION_KEY: undefined,
      ENCRYPTION_KEY_STORE: {
        get: vi.fn(async () => {
          throw new Error("store unavailable")
        }),
      },
      get NODE_ENV() {
        envChecks += 1
        return envChecks <= 1 ? "development" : "test"
      },
    } as unknown as Env
    const dev503Res = await handler.fetch(
      request("POST", [mobilePush], { Authorization: "Bearer dev-internal-token" }),
      strictDevFailEnv,
    )
    expect(dev503Res.status).toBe(503)
    expect(dev503Res.headers.get("cache-control")).toBe("no-store")
    await expect(dev503Res.json()).resolves.toEqual({ error: "service temporarily unavailable" })
    expect(mockLogError).toHaveBeenCalledWith("queue_secret_resolution_failed", {
      binding: "ENCRYPTION_KEY_STORE",
      reason: "read_failed",
    })
    expect(writeDataPoint).toHaveBeenCalledTimes(1)
    const devDp = writeDataPoint.mock.calls[0]![0] as { blobs: string[]; doubles: number[] }
    expect(devDp.blobs[0]).toBe("operation")
    expect(devDp.blobs[1]).toBe("worker.secret_resolve")
    expect(devDp.blobs[6]).toBe("queue_dev_http")
    expect(devDp.blobs[7]).toBe("encryption_key_store")
    expect(devDp.blobs[8]).toBe("error")
    expect(devDp.blobs[9]).toBe("read_failed")
    expect(devDp.doubles[0]).toBeGreaterThanOrEqual(0)
  })
})
