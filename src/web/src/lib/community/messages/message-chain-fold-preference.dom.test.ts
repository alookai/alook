import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { clearAccountLocalStorage } from "../account-local-storage"
import {
  MESSAGE_CHAIN_FOLD_CHANGE_EVENT,
  getMessageChainFoldEnabled,
  messageChainFoldStorageKey,
  setMessageChainFoldEnabled,
  syncMessageChainFoldFromStorage,
} from "./message-chain-fold-preference"

beforeEach(() => {
  window.localStorage.clear()
  syncMessageChainFoldFromStorage(null, null)
})

afterEach(() => {
  window.localStorage.clear()
  syncMessageChainFoldFromStorage(null, null)
  vi.restoreAllMocks()
})

describe("message-chain-fold-preference", () => {
  it("defaults to enabled (true) and persists false as '0' per account", () => {
    expect(getMessageChainFoldEnabled("u1")).toBe(true)
    expect(window.localStorage.getItem(messageChainFoldStorageKey("u1"))).toBeNull()

    const events = vi.fn()
    window.addEventListener(MESSAGE_CHAIN_FOLD_CHANGE_EVENT, events)

    setMessageChainFoldEnabled(false, "u1")
    expect(getMessageChainFoldEnabled("u1")).toBe(false)
    expect(window.localStorage.getItem(messageChainFoldStorageKey("u1"))).toBe("0")
    expect(events).toHaveBeenCalledTimes(1)

    // No-op repeat write does not re-emit
    setMessageChainFoldEnabled(false, "u1")
    expect(events).toHaveBeenCalledTimes(1)

    // Re-enabling cleans up the localStorage entry back to default
    setMessageChainFoldEnabled(true, "u1")
    expect(getMessageChainFoldEnabled("u1")).toBe(true)
    expect(window.localStorage.getItem(messageChainFoldStorageKey("u1"))).toBeNull()
    expect(events).toHaveBeenCalledTimes(2)

    window.removeEventListener(MESSAGE_CHAIN_FOLD_CHANGE_EVENT, events)
  })

  it("hydrates stored false values and syncs cross-tab storage events and account sign-out resets", () => {
    const key = messageChainFoldStorageKey("u2")
    window.localStorage.setItem(key, "0")
    expect(getMessageChainFoldEnabled("u2")).toBe(false)

    expect(syncMessageChainFoldFromStorage("unrelated-key", "0")).toBe(false)
    expect(syncMessageChainFoldFromStorage(key, null)).toBe(true)
    expect(getMessageChainFoldEnabled("u2")).toBe(true)

    setMessageChainFoldEnabled(false, "u2")
    expect(getMessageChainFoldEnabled("u2")).toBe(false)

    // Account sign-out clears prefixed localStorage keys and resets the memory cache.
    clearAccountLocalStorage("u2")
    expect(window.localStorage.getItem(key)).toBeNull()
    expect(getMessageChainFoldEnabled("u2")).toBe(true)
  })
})
