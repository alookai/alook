import { afterEach, describe, expect, it, vi } from "vitest"
import {
  flushForumTitleDraft,
  forumTitleDraftKey,
  readForumTitleDraft,
  scheduleForumTitleDraftWrite,
  writeForumTitleDraft,
} from "./forum-title-draft"

describe("forum-title-draft debounced storage", () => {
  afterEach(() => {
    vi.useRealTimers()
    sessionStorage.clear()
  })

  it("coalesces rapid typing into a single debounced sessionStorage write and flushes cleanly", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem")
    try {
      scheduleForumTitleDraftWrite("ch_1", "a")
      scheduleForumTitleDraftWrite("ch_1", "ab")
      scheduleForumTitleDraftWrite("ch_1", "abc")
      expect(setItemSpy).not.toHaveBeenCalled()
      expect(readForumTitleDraft("ch_1")).toBe("abc")

      vi.advanceTimersByTime(300)
      expect(setItemSpy).toHaveBeenCalledTimes(1)
      expect(sessionStorage.getItem(forumTitleDraftKey("ch_1"))).toBe("abc")

      // Explicit flush writes pending draft immediately before debounce elapses.
      setItemSpy.mockClear()
      scheduleForumTitleDraftWrite("ch_1", "abcd")
      flushForumTitleDraft("ch_1")
      expect(setItemSpy).toHaveBeenCalledTimes(1)
      expect(sessionStorage.getItem(forumTitleDraftKey("ch_1"))).toBe("abcd")

      // Immediate clear cancels any pending write.
      setItemSpy.mockClear()
      scheduleForumTitleDraftWrite("ch_1", "pending")
      writeForumTitleDraft("ch_1", "")
      vi.advanceTimersByTime(500)
      expect(sessionStorage.getItem(forumTitleDraftKey("ch_1"))).toBeNull()
    } finally {
      setItemSpy.mockRestore()
    }
  })
})
