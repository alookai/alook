import { afterEach, beforeEach, vi } from "vitest"
import { createMockDONamespace } from "../__mocks__/cf"
import routerHandler from "../index"

vi.mock("../ws-durable", () => ({
  WebSocketDurableObject: class { },
}))
vi.mock("../rate-limit-do", () => ({
  RateLimitDurableObject: class { },
}))
vi.mock("../owner-schedule-do", () => ({
  OwnerScheduleDurableObject: class { },
}))

const sharedMocks = vi.hoisted(() => {
  const createDb = vi.fn(() => ({}))
  const hashCredential = vi.fn(async (bearer: string) => `sha256:${bearer}`)
  const doNameFromHash = vi.fn((hash: string) => hash.slice(0, 32))
  const getActiveDoNamesForMachine = vi.fn(async (_db: unknown, _machineId: string) => [] as string[])
  const withD1Retry = vi.fn(async <T>(fn: () => Promise<T>, _opts?: unknown): Promise<T> => fn())
  const debug = vi.fn()
  const info = vi.fn()
  const warn = vi.fn()
  const error = vi.fn()
  const logger: Record<string, unknown> = { debug, info, warn, error }
  const child = vi.fn(() => logger)
  logger.child = child
  return {
    createDb,
    hashCredential,
    doNameFromHash,
    getActiveDoNamesForMachine,
    withD1Retry,
    logger,
    loggerChild: child,
    loggerDebug: debug,
    loggerInfo: info,
    loggerWarn: warn,
    loggerError: error,
  }
})

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    createDb: (d1?: unknown) => (sharedMocks.createDb as (d?: unknown) => unknown)(d1),
    withD1Retry: <T>(fn: () => Promise<T>, opts?: unknown): Promise<T> => (
      sharedMocks.withD1Retry(fn, opts) as Promise<T>
    ),
    queries: {
      ...actual.queries,
      communityMachine: {
        ...actual.queries.communityMachine,
        hashCredential: (bearer: string) => sharedMocks.hashCredential(bearer),
        doNameFromHash: (hash: string) => sharedMocks.doNameFromHash(hash),
        getActiveDoNamesForMachine: (db: unknown, machineId: string) => (
          sharedMocks.getActiveDoNamesForMachine(db, machineId)
        ),
      },
    },
  }
})
vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    createLogger: () => sharedMocks.logger,
  }
})

export interface RouterTestContext {
  doMock: ReturnType<typeof createMockDONamespace>
  rateLimitMock: ReturnType<typeof createMockDONamespace>
  ownerScheduleMock: ReturnType<typeof createMockDONamespace>
  env: {
    WS_DO: DurableObjectNamespace
    RATE_LIMIT_DO: DurableObjectNamespace
    OWNER_SCHEDULE_DO: DurableObjectNamespace
  }
}

export type RouterHandler = (typeof import("../index"))["default"]

export function getSharedMocks(): typeof sharedMocks {
  return sharedMocks
}

export function createRouterTestContext(): RouterTestContext {
  const doMock = createMockDONamespace()
  const rateLimitMock = createMockDONamespace()
  const ownerScheduleMock = createMockDONamespace()
  const env = {
    WS_DO: doMock.namespace,
    RATE_LIMIT_DO: rateLimitMock.namespace,
    OWNER_SCHEDULE_DO: ownerScheduleMock.namespace,
  } as unknown as RouterTestContext["env"]
  return { doMock, rateLimitMock, ownerScheduleMock, env }
}

export function loadRouter(options?: { raw?: boolean }): RouterHandler {
  if (options?.raw) return routerHandler
  return {
    fetch(request, env) {
      const isMutation = request.method === "POST" || request.method === "PUT" || request.method === "PATCH"
      const contentType = Object.fromEntries(request.headers)["content-type"]
      if (isMutation && (!contentType || contentType === "text/plain;charset=UTF-8")) {
        const headers = new Headers(request.headers)
        headers.set("Content-Type", "application/json")
        return routerHandler.fetch(new Request(request, { headers }), env)
      }
      return routerHandler.fetch(request, env)
    },
  }
}

export function getRouterSharedMocks() {
  return {
    shared: sharedMocks,
    mockHashCredential: sharedMocks.hashCredential,
    mockDoNameFromHash: sharedMocks.doNameFromHash,
    mockGetActiveDoNamesForMachine: sharedMocks.getActiveDoNamesForMachine,
    mockWithD1Retry: sharedMocks.withD1Retry,
    loggerMocks: {
      child: sharedMocks.loggerChild,
      debug: sharedMocks.loggerDebug,
      info: sharedMocks.loggerInfo,
      warn: sharedMocks.loggerWarn,
    },
  }
}

export function useRouterSuite() {
  const state: {
    handler: RouterHandler
    doMock: RouterTestContext["doMock"]
    rateLimitMock: RouterTestContext["rateLimitMock"]
    env: RouterTestContext["env"]
  } = {
    handler: undefined as unknown as RouterHandler,
    doMock: undefined as unknown as RouterTestContext["doMock"],
    rateLimitMock: undefined as unknown as RouterTestContext["rateLimitMock"],
    env: undefined as unknown as RouterTestContext["env"],
  }

  beforeEach(async () => {
    vi.resetModules()
    vi.clearAllMocks()
    const context = createRouterTestContext()
    state.doMock = context.doMock
    state.rateLimitMock = context.rateLimitMock
    state.env = context.env
    state.handler = await loadRouter()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.clearAllMocks()
    vi.resetModules()
    state.doMock = undefined as unknown as RouterTestContext["doMock"]
    state.rateLimitMock = undefined as unknown as RouterTestContext["rateLimitMock"]
    state.env = undefined as unknown as RouterTestContext["env"]
    state.handler = undefined as unknown as RouterHandler
  })

  return state
}
