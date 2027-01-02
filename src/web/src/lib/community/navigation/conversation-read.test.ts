import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  CONVERSATION_READ_TIMEOUT_MS,
  ConversationReadTimeoutError,
  conversationReadRetryPolicy,
  getOfflineAwareErrorBackoffInterval,
  isConversationAccessError,
  isConversationAnchorMissingError,
  isNavigatorOffline,
  resetOfflineAwareErrorBackoff,
  retryConversationRead,
  withConversationReadDeadline,
} from "./conversation-read"
import { COMMUNITY_CONVERSATION_ANCHOR_MISSING } from "@alook/shared"

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe("conversation read deadline", () => {
  it("rejects a transport that ignores cancellation and aborts its original publication signal", async () => {
    let resolve!: (value: string) => void
    let signal!: AbortSignal
    const read = withConversationReadDeadline(undefined, (current) => {
      signal = current
      return new Promise<string>((done) => { resolve = done })
    })
    const result = expect(read).rejects.toBeInstanceOf(ConversationReadTimeoutError)
    await vi.advanceTimersByTimeAsync(CONVERSATION_READ_TIMEOUT_MS)
    await result
    expect(signal.aborted).toBe(true)
    expect(retryConversationRead(0, signal.reason)).toBe(false)
    resolve("late")
    await Promise.resolve()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("keeps a successful empty result distinct from a timeout and disposes the timer", async () => {
    await expect(withConversationReadDeadline(undefined, async () => [])).resolves.toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("follows the original Query cancellation without starting a replacement read", async () => {
    const controller = new AbortController()
    const transport = vi.fn((_signal: AbortSignal) => new Promise<never>(() => {}))
    const read = withConversationReadDeadline(controller.signal, transport)
    const result = expect(read).rejects.toMatchObject({ name: "AbortError" })
    await Promise.resolve()
    controller.abort(new DOMException("Account retired", "AbortError"))
    await result
    expect(transport).toHaveBeenCalledOnce()
    expect(transport.mock.calls[0][0].aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("does not start a read whose original owner is already retired", async () => {
    const controller = new AbortController()
    controller.abort()
    const transport = vi.fn(async () => "unexpected")
    await expect(withConversationReadDeadline(controller.signal, transport)).rejects.toMatchObject({ name: "AbortError" })
    expect(transport).not.toHaveBeenCalled()
  })

  it("retains one ordinary transient retry and refuses auth, access and timeout retries", () => {
    expect(retryConversationRead(0, new Error("transient"))).toBe(true)
    expect(retryConversationRead(1, new Error("transient"))).toBe(false)
    for (const status of [401, 403, 404]) expect(retryConversationRead(0, Object.assign(new Error("denied"), { status }))).toBe(false)
    expect(retryConversationRead(0, new ConversationReadTimeoutError())).toBe(false)
  })
  it("distinguishes a missing selected anchor from target access denial without retrying the missing anchor", () => {
    const missing = Object.assign(new Error("anchor not found"), { status: 404, details: [COMMUNITY_CONVERSATION_ANCHOR_MISSING] })
    expect(isConversationAnchorMissingError(missing)).toBe(true)
    expect(isConversationAccessError(missing)).toBe(false)
    expect(retryConversationRead(0, missing)).toBe(false)
    expect(isConversationAccessError(Object.assign(new Error("not found"), { status: 404 }))).toBe(true)
  })
  it("keeps cancellation and deadline behavior when AbortSignal.any is unavailable", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, "any")
    Object.defineProperty(AbortSignal, "any", { configurable: true, value: undefined })
    try {
      const controller = new AbortController()
      let child!: AbortSignal
      const read = withConversationReadDeadline(controller.signal, (signal) => { child = signal; return new Promise<never>(() => {}) })
      const result = expect(read).rejects.toMatchObject({ name: "AbortError" })
      controller.abort()
      await result
      expect(child.aborted).toBe(true)
      const timed = withConversationReadDeadline(undefined, () => new Promise<never>(() => {}))
      const timeout = expect(timed).rejects.toBeInstanceOf(ConversationReadTimeoutError)
      await vi.advanceTimersByTimeAsync(CONVERSATION_READ_TIMEOUT_MS)
      await timeout
    } finally {
      if (descriptor) Object.defineProperty(AbortSignal, "any", descriptor)
      else Reflect.deleteProperty(AbortSignal, "any")
    }
  })

  it("backs off error polling exponentially, pauses while navigator.onLine is false, and resets on recovery or explicit reset", () => {
    const onLineDesc = Object.getOwnPropertyDescriptor(navigator, "onLine")
    const setOnline = (value: boolean) => {
      Object.defineProperty(navigator, "onLine", { configurable: true, value })
    }
    try {
      setOnline(true)
      expect(isNavigatorOffline()).toBe(false)
      const query = { state: { status: "error", error: new Error("net"), errorUpdatedAt: 100, dataUpdatedAt: 0 } }
      const shouldPoll = () => true

      expect(getOfflineAwareErrorBackoffInterval(query, shouldPoll)).toBe(5_000)
      // Same errorUpdatedAt does not double-increment backoff
      expect(getOfflineAwareErrorBackoffInterval(query, shouldPoll)).toBe(5_000)
      query.state.errorUpdatedAt = 200
      expect(getOfflineAwareErrorBackoffInterval(query, shouldPoll)).toBe(10_000)
      query.state.errorUpdatedAt = 300
      expect(getOfflineAwareErrorBackoffInterval(query, shouldPoll)).toBe(20_000)
      query.state.errorUpdatedAt = 400
      expect(getOfflineAwareErrorBackoffInterval(query, shouldPoll)).toBe(40_000)
      query.state.errorUpdatedAt = 500
      expect(getOfflineAwareErrorBackoffInterval(query, shouldPoll)).toBe(60_000)
      query.state.errorUpdatedAt = 600
      expect(getOfflineAwareErrorBackoffInterval(query, shouldPoll)).toBe(60_000)

      // Explicit reset brings backoff back to 5s
      resetOfflineAwareErrorBackoff(query)
      resetOfflineAwareErrorBackoff(undefined)
      expect(getOfflineAwareErrorBackoffInterval(query, shouldPoll)).toBe(5_000)

      // Offline pauses polling and blocks retry amplification
      setOnline(false)
      expect(isNavigatorOffline()).toBe(true)
      expect(getOfflineAwareErrorBackoffInterval(query, shouldPoll)).toBe(false)
      expect(conversationReadRetryPolicy(3)(0, new Error("offline"))).toBe(false)

      // Online resumes; success resets backoff
      setOnline(true)
      expect(conversationReadRetryPolicy(3)(0, new Error("transient"))).toBe(true)
      query.state.status = "success"
      expect(getOfflineAwareErrorBackoffInterval(query, shouldPoll)).toBe(false)
      query.state.status = "error"
      query.state.dataUpdatedAt = 700
      query.state.errorUpdatedAt = 800
      expect(getOfflineAwareErrorBackoffInterval(query, shouldPoll)).toBe(5_000)
    } finally {
      if (onLineDesc) Object.defineProperty(navigator, "onLine", onLineDesc)
      else Reflect.deleteProperty(navigator, "onLine")
    }
  })

})
