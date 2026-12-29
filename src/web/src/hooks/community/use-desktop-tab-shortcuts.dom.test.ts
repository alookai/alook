import { describe, expect, it, vi } from "vitest"
import { fireEvent, renderHook } from "@/test/react-dom-harness"
import { createDesktopCloseTabDeduper, useDesktopTabShortcuts } from "./use-desktop-tab-shortcuts"

describe("useDesktopTabShortcuts", () => {
  it("uses Meta on macOS while preserving Ctrl+T and Ctrl+W for text editing, and Ctrl+Tab for cycling", () => {
    const handlers = {
      onNewTab: vi.fn(),
      onCloseTab: vi.fn(),
      onReopenClosedTab: vi.fn(),
      onActivateIndex: vi.fn(),
      onCycleTab: vi.fn(),
    }

    renderHook(() => useDesktopTabShortcuts({ enabled: true, platform: "macos", handlers }))

    // Ctrl+T and Ctrl+W on macOS MUST NOT trigger tab shortcuts.
    fireEvent.keyDown(window, { key: "t", ctrlKey: true })
    fireEvent.keyDown(window, { key: "w", ctrlKey: true })
    expect(handlers.onNewTab).not.toHaveBeenCalled()
    expect(handlers.onCloseTab).not.toHaveBeenCalled()

    // Cmd shortcuts work on macOS.
    fireEvent.keyDown(window, { key: "t", metaKey: true })
    fireEvent.keyDown(window, { key: "w", metaKey: true })
    fireEvent.keyDown(window, { key: "T", metaKey: true, shiftKey: true })
    fireEvent.keyDown(window, { key: "3", metaKey: true })
    fireEvent.keyDown(window, { key: "9", metaKey: true })
    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true })
    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true, shiftKey: true })

    expect(handlers.onNewTab).toHaveBeenCalledTimes(1)
    expect(handlers.onCloseTab).toHaveBeenCalledTimes(1)
    expect(handlers.onReopenClosedTab).toHaveBeenCalledTimes(1)
    expect(handlers.onActivateIndex).toHaveBeenNthCalledWith(1, 3)
    expect(handlers.onActivateIndex).toHaveBeenNthCalledWith(2, 9)
    expect(handlers.onCycleTab).toHaveBeenNthCalledWith(1, 1)
    expect(handlers.onCycleTab).toHaveBeenNthCalledWith(2, -1)
  })

  it("uses Ctrl on Windows/Linux and respects IME composition, repeat, and blocking modal guards", () => {
    const handlers = {
      onNewTab: vi.fn(),
      onCloseTab: vi.fn(),
      onReopenClosedTab: vi.fn(),
      onActivateIndex: vi.fn(),
      onCycleTab: vi.fn(),
    }

    renderHook(() => useDesktopTabShortcuts({ enabled: true, platform: "windows", handlers }))

    // Repeat on Ctrl+W ignored.
    fireEvent.keyDown(window, { key: "w", ctrlKey: true, repeat: true })
    // IME composition ignored (isComposing, Process, and legacy WebKit keyCode 229).
    fireEvent.keyDown(window, { key: "t", ctrlKey: true, isComposing: true })
    fireEvent.keyDown(window, { key: "Process", ctrlKey: true })
    fireEvent.keyDown(window, { key: "t", ctrlKey: true, keyCode: 229 })
    expect(handlers.onNewTab).not.toHaveBeenCalled()
    expect(handlers.onCloseTab).not.toHaveBeenCalled()

    // Blocking modal suppresses tab shortcuts.
    const dialog = document.createElement("div")
    dialog.setAttribute("role", "dialog")
    document.body.appendChild(dialog)
    fireEvent.keyDown(window, { key: "t", ctrlKey: true })
    expect(handlers.onNewTab).not.toHaveBeenCalled()
    dialog.remove()

    fireEvent.keyDown(window, { key: "t", ctrlKey: true })
    fireEvent.keyDown(window, { key: "w", ctrlKey: true })
    expect(handlers.onNewTab).toHaveBeenCalledTimes(1)
    expect(handlers.onCloseTab).toHaveBeenCalledTimes(1)
  })

  it("deduplicates cross-source native and keydown close-tab events only on Linux within the window", () => {
    let now = 1_000
    const linuxDeduper = createDesktopCloseTabDeduper("linux", () => now)

    // Native Ctrl+W menu event followed immediately by Web keydown suppresses the duplicate.
    expect(linuxDeduper("native")).toBe(true)
    now += 20
    expect(linuxDeduper("keydown")).toBe(false)

    // Next press after dedup reset succeeds (even within 150ms) and reverse order also deduplicates.
    now += 20
    expect(linuxDeduper("keydown")).toBe(true)
    now += 40
    expect(linuxDeduper("native")).toBe(false)

    // Same-source rapid taps and events outside the 150ms window are never suppressed.
    now += 10
    expect(linuxDeduper("native")).toBe(true)
    now += 10
    expect(linuxDeduper("native")).toBe(true)
    now += 200
    expect(linuxDeduper("keydown")).toBe(true)

    // Windows and macOS are untouched.
    const winDeduper = createDesktopCloseTabDeduper("windows", () => 1_000)
    expect(winDeduper("native")).toBe(true)
    expect(winDeduper("keydown")).toBe(true)
    const macDeduper = createDesktopCloseTabDeduper("macos", () => 1_000)
    expect(macDeduper("native")).toBe(true)
    expect(macDeduper("keydown")).toBe(true)
  })
})
