import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ normalize: vi.fn() }))

vi.mock("./consecutive-hard-break", () => ({
  normalizeConsecutiveTerminalHardBreak: (...args: unknown[]) =>
    mocks.normalize(...args),
}))

import { createComposerDomKeyDownGuard, handleComposerEditorKeyDown } from "./composer-keydown"

function event(overrides: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return {
    key: "Enter",
    shiftKey: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    isComposing: false,
    preventDefault: vi.fn(),
    ...overrides,
  } as unknown as KeyboardEvent
}

function options(overrides: Record<string, unknown> = {}) {
  return {
    hoverCapable: true,
    channelRefOpen: false,
    isForumThreadBody: false,
    mentionOpen: false,
    send: vi.fn(),
    ...overrides,
  }
}

const idleView = { composing: false } as never

describe("handleComposerEditorKeyDown", () => {
  beforeEach(() => {
    mocks.normalize.mockReset()
    mocks.normalize.mockReturnValue(false)
  })

  it("sends on unmodified Enter when hover-capable", () => {
    const key = event()
    const opts = options()
    expect(handleComposerEditorKeyDown(idleView, key, opts)).toBe(true)
    expect(key.preventDefault).toHaveBeenCalledOnce()
    expect(opts.send).toHaveBeenCalledOnce()
  })

  it.each(["metaKey", "ctrlKey", "altKey"] as const)(
    "never submits on %s+Enter in chat mode or Alt+Enter in forum mode",
    (modifier) => {
      const chatKey = event({ [modifier]: true })
      const chatOpts = options()
      expect(handleComposerEditorKeyDown(idleView, chatKey, chatOpts)).toBe(false)
      expect(chatKey.preventDefault).not.toHaveBeenCalled()
      expect(chatOpts.send).not.toHaveBeenCalled()

      const forumKey = event({ shiftKey: true, [modifier]: true })
      const forumOpts = options({ isForumThreadBody: true })
      expect(handleComposerEditorKeyDown(idleView, forumKey, forumOpts)).toBe(false)
      expect(forumKey.preventDefault).not.toHaveBeenCalled()
      expect(forumOpts.send).not.toHaveBeenCalled()
    },
  )

  it("delegates Shift+Enter directly to consecutive hard-break normalization", () => {
    const key = event({ shiftKey: true })
    const view = { composing: false, identity: "view" }
    const opts = options()
    mocks.normalize.mockReturnValue(true)
    expect(handleComposerEditorKeyDown(view as never, key, opts)).toBe(true)
    expect(mocks.normalize).toHaveBeenCalledWith(view, key)
    expect(opts.send).not.toHaveBeenCalled()
  })

  it("leaves coarse Enter as a newline without sending", () => {
    const key = event()
    const opts = options({ hoverCapable: false })
    expect(handleComposerEditorKeyDown(idleView, key, opts)).toBe(false)
    expect(opts.send).not.toHaveBeenCalled()
  })

  it.each([
    { mentionOpen: true },
    { channelRefOpen: true },
  ])("keeps suggestion ownership for %o", (override) => {
    const enterKey = event()
    const shiftEnterKey = event({ shiftKey: true })
    const opts = options(override)
    expect(handleComposerEditorKeyDown(idleView, enterKey, opts)).toBe(false)
    expect(handleComposerEditorKeyDown(idleView, shiftEnterKey, opts)).toBe(false)
    expect(opts.send).not.toHaveBeenCalled()
    expect(mocks.normalize).not.toHaveBeenCalled()
  })

  it("blocks send and hard-break normalization during IME composition via event.isComposing or view.composing", () => {
    const opts = options()
    expect(handleComposerEditorKeyDown(idleView, event({ isComposing: true }), opts)).toBe(false)
    expect(handleComposerEditorKeyDown({ composing: true } as never, event(), opts)).toBe(false)
    expect(handleComposerEditorKeyDown({ composing: true } as never, event({ shiftKey: true }), opts)).toBe(false)
    expect(opts.send).not.toHaveBeenCalled()
    expect(mocks.normalize).not.toHaveBeenCalled()
  })

  it("submits forum post on Cmd/Ctrl+Enter and keeps Shift+Enter and Enter as newlines", () => {
    const opts = options({ isForumThreadBody: true })
    const cmdSubmit = event({ metaKey: true })
    expect(handleComposerEditorKeyDown(idleView, cmdSubmit, opts)).toBe(true)
    expect(opts.send).toHaveBeenCalledTimes(1)

    const ctrlSubmit = event({ ctrlKey: true })
    expect(handleComposerEditorKeyDown(idleView, ctrlSubmit, opts)).toBe(true)
    expect(opts.send).toHaveBeenCalledTimes(2)

    const shiftNewline = event({ shiftKey: true })
    expect(handleComposerEditorKeyDown(idleView, shiftNewline, opts)).toBe(false)

    const newline = event()
    expect(handleComposerEditorKeyDown(idleView, newline, opts)).toBe(false)
    expect(opts.send).toHaveBeenCalledTimes(2)
  })
})

describe("createComposerDomKeyDownGuard", () => {
  it.each(["Enter", "Tab"])("suppresses one immediate post-compositionend %s on Safari with preventDefault then allows the next", (key) => {
    let clock = 1_000
    const guard = createComposerDomKeyDownGuard({ now: () => clock, isSafari: () => true })
    guard.onCompositionStart()
    const composingKey = event({ key, isComposing: true })
    expect(guard.onKeyDown(idleView, composingKey)).toBe(true)
    expect(composingKey.preventDefault).not.toHaveBeenCalled()
    const keyCode229Key = event({ key, isComposing: false })
    Object.defineProperty(keyCode229Key, "keyCode", { value: 229 })
    expect(guard.onKeyDown(idleView, keyCode229Key)).toBe(true)
    expect(keyCode229Key.preventDefault).not.toHaveBeenCalled()
    const processKey = event({ key: "Process", isComposing: false })
    expect(guard.onKeyDown(idleView, processKey)).toBe(true)
    expect(processKey.preventDefault).not.toHaveBeenCalled()
    guard.onCompositionEnd()
    clock += 40
    const suppressed = event({ key })
    expect(guard.onKeyDown(idleView, suppressed)).toBe(true)
    expect(suppressed.preventDefault).toHaveBeenCalledOnce()
    const next = event({ key })
    expect(guard.onKeyDown(idleView, next)).toBe(false)
    expect(next.preventDefault).not.toHaveBeenCalled()
  })

  it.each(["Enter", "Tab"])("does not swallow post-compositionend %s within 100ms on non-Safari browsers", (key) => {
    let clock = 1_000
    const guard = createComposerDomKeyDownGuard({ now: () => clock, isSafari: () => false })
    guard.onCompositionStart()
    guard.onCompositionEnd()
    clock += 40
    expect(guard.onKeyDown(idleView, event({ key }))).toBe(false)
  })

  it("allows Enter once the 100ms post-compositionend window expires on Safari", () => {
    let clock = 1_000
    const guard = createComposerDomKeyDownGuard({ now: () => clock, isSafari: () => true })
    guard.onCompositionEnd()
    clock += 101
    const allowed = event({ key: "Enter" })
    expect(guard.onKeyDown(idleView, allowed)).toBe(false)
    expect(allowed.preventDefault).not.toHaveBeenCalled()
  })

  it("consumes the post-compositionend window on any non-confirm key without suppressing it", () => {
    let clock = 1_000
    const guard = createComposerDomKeyDownGuard({ now: () => clock, isSafari: () => true })
    guard.onCompositionEnd()
    clock += 10
    expect(guard.onKeyDown(idleView, event({ key: "a" }))).toBe(false)
    expect(guard.onKeyDown(idleView, event({ key: "Enter" }))).toBe(false)
  })

  it.each(["Delete", "Backspace", "Enter", "Escape", " ", "ArrowDown", "1"])(
    "blocks %s during IME composition before ProseMirror forceFlush without preventDefault",
    (key) => {
      const guard = createComposerDomKeyDownGuard({ isSafari: () => false })
      const byEvent = event({ key, isComposing: true })
      expect(guard.onKeyDown(idleView, byEvent)).toBe(true)
      expect(byEvent.preventDefault).not.toHaveBeenCalled()
      const byView = event({ key })
      expect(guard.onKeyDown({ composing: true } as never, byView)).toBe(true)
      expect(byView.preventDefault).not.toHaveBeenCalled()
    },
  )
})
