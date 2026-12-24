import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { useRailDockPreference } from "@/hooks/community/use-rail-dock-preference"
import { clearAccountLocalStorage } from "../account-local-storage"
import {
  DEFAULT_RAIL_DOCK_PREFERENCE,
  RAIL_DOCK_PREFERENCE_CHANGE_EVENT,
  getRailDockPreference,
  railDockPreferenceStorageKey,
  setRailDockPreference,
  syncRailDockPreferenceFromStorage,
} from "./rail-dock-preference"

beforeEach(() => {
  window.localStorage.clear()
  syncRailDockPreferenceFromStorage(null, null)
})

afterEach(() => {
  window.localStorage.clear()
  syncRailDockPreferenceFromStorage(null, null)
  vi.restoreAllMocks()
})

describe("rail-dock-preference", () => {
  it("defaults to both enabled with referentially stable snapshots across all 4 visibility modes", () => {
    expect(getRailDockPreference("u1")).toBe(DEFAULT_RAIL_DOCK_PREFERENCE)
    expect(getRailDockPreference("u1")).toEqual({ showCombo: true, showTasks: true })
    expect(window.localStorage.getItem(railDockPreferenceStorageKey("u1"))).toBeNull()

    const events = vi.fn()
    window.addEventListener(RAIL_DOCK_PREFERENCE_CHANGE_EVENT, events)

    // Mode 2: Tasks only
    setRailDockPreference({ showCombo: false }, "u1")
    const tasksOnly = getRailDockPreference("u1")
    expect(tasksOnly).toEqual({ showCombo: false, showTasks: true })
    expect(window.localStorage.getItem(railDockPreferenceStorageKey("u1"))).toBe(
      JSON.stringify({ showCombo: false, showTasks: true }),
    )
    expect(events).toHaveBeenCalledTimes(1)

    // No-op write does not re-emit
    setRailDockPreference({ showCombo: false }, "u1")
    expect(getRailDockPreference("u1")).toBe(tasksOnly)
    expect(events).toHaveBeenCalledTimes(1)

    // Mode 3: Both off
    setRailDockPreference({ showTasks: false }, "u1")
    expect(getRailDockPreference("u1")).toEqual({ showCombo: false, showTasks: false })
    expect(events).toHaveBeenCalledTimes(2)

    // Mode 4: Bots only
    setRailDockPreference({ showCombo: true }, "u1")
    expect(getRailDockPreference("u1")).toEqual({ showCombo: true, showTasks: false })
    expect(events).toHaveBeenCalledTimes(3)

    // Restoring default cleans up localStorage entry
    setRailDockPreference({ showTasks: true }, "u1")
    expect(getRailDockPreference("u1")).toBe(DEFAULT_RAIL_DOCK_PREFERENCE)
    expect(window.localStorage.getItem(railDockPreferenceStorageKey("u1"))).toBeNull()
    expect(events).toHaveBeenCalledTimes(4)

    window.removeEventListener(RAIL_DOCK_PREFERENCE_CHANGE_EVENT, events)
  })

  it("isolates accounts, fails safely on corrupt or restricted storage, and resets on sign-out", () => {
    expect(railDockPreferenceStorageKey(null)).toBe("community:railDock:default")
    expect(railDockPreferenceStorageKey("u2")).toBe("community:railDock:u2")

    // Corrupt / non-object payloads default cleanly to both true
    const u2Key = railDockPreferenceStorageKey("u2")
    window.localStorage.setItem(u2Key, "{not-valid-json")
    expect(getRailDockPreference("u2")).toBe(DEFAULT_RAIL_DOCK_PREFERENCE)

    syncRailDockPreferenceFromStorage(null, null)
    window.localStorage.setItem(u2Key, "123")
    expect(getRailDockPreference("u2")).toBe(DEFAULT_RAIL_DOCK_PREFERENCE)

    // Valid persisted state hydrates per account without affecting other accounts
    syncRailDockPreferenceFromStorage(null, null)
    window.localStorage.setItem(u2Key, JSON.stringify({ showCombo: true, showTasks: false }))
    expect(getRailDockPreference("u2")).toEqual({ showCombo: true, showTasks: false })
    expect(getRailDockPreference("u3")).toBe(DEFAULT_RAIL_DOCK_PREFERENCE)

    // Cross-tab storage sync ignores unrelated keys and handles full-clear (key === null)
    expect(syncRailDockPreferenceFromStorage("unrelated:key", "0")).toBe(false)
    expect(syncRailDockPreferenceFromStorage(u2Key, JSON.stringify({ showCombo: false, showTasks: false }))).toBe(true)
    expect(getRailDockPreference("u2")).toEqual({ showCombo: false, showTasks: false })
    expect(syncRailDockPreferenceFromStorage(u2Key, null)).toBe(true)
    expect(getRailDockPreference("u2")).toBe(DEFAULT_RAIL_DOCK_PREFERENCE)

    // Account sign-out clears prefixed keys and resets memory cache
    setRailDockPreference({ showCombo: false, showTasks: false }, "u2")
    expect(window.localStorage.getItem(u2Key)).not.toBeNull()
    clearAccountLocalStorage("u2")
    expect(window.localStorage.getItem(u2Key)).toBeNull()
    expect(getRailDockPreference("u2")).toBe(DEFAULT_RAIL_DOCK_PREFERENCE)

    // Restricted localStorage read/write never throws
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked") })
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked") })
    syncRailDockPreferenceFromStorage(null, null)
    expect(getRailDockPreference("u4")).toBe(DEFAULT_RAIL_DOCK_PREFERENCE)
    expect(() => setRailDockPreference({ showCombo: false }, "u4")).not.toThrow()
    expect(getRailDockPreference("u4")).toEqual({ showCombo: false, showTasks: true })
  })

  it("subscribes reactively via useRailDockPreference to local updates and cross-tab storage events", () => {
    const { result } = renderHook(() => useRailDockPreference("u-hook"))
    expect(result.current.showCombo).toBe(true)
    expect(result.current.showTasks).toBe(true)

    act(() => {
      result.current.setShowTasks(false)
    })
    expect(result.current.showTasks).toBe(false)
    expect(result.current.showCombo).toBe(true)

    act(() => {
      result.current.setShowCombo(false)
    })
    expect(result.current.showCombo).toBe(false)
    expect(result.current.showTasks).toBe(false)

    act(() => {
      result.current.setPreference({ showCombo: true, showTasks: true })
    })
    expect(result.current.showCombo).toBe(true)
    expect(result.current.showTasks).toBe(true)

    // Cross-tab storage event updates the hook live; unrelated storage events are ignored
    const key = railDockPreferenceStorageKey("u-hook")
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "other:key", newValue: "1" }))
      window.dispatchEvent(
        new StorageEvent("storage", {
          key,
          newValue: JSON.stringify({ showCombo: false, showTasks: true }),
        }),
      )
    })
    expect(result.current.showCombo).toBe(false)
    expect(result.current.showTasks).toBe(true)
  })
})
