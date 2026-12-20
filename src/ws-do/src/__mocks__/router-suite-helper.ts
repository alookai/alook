import { afterEach, beforeEach, vi } from "vitest"
import {
  createRouterTestContext,
  getSharedMocks,
  loadRouter,
  type RouterHandler,
  type RouterTestContext,
} from "../routes/test-harness"

export function getRouterSharedMocks() {
  const shared = getSharedMocks()
  return {
    shared,
    mockHashCredential: shared.hashCredential,
    mockDoNameFromHash: shared.doNameFromHash,
    mockGetActiveDoNamesForMachine: shared.getActiveDoNamesForMachine,
    mockWithD1Retry: shared.withD1Retry,
    loggerMocks: {
      child: shared.loggerChild,
      debug: shared.loggerDebug,
      info: shared.loggerInfo,
      warn: shared.loggerWarn,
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
