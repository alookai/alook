import { describe, expect, it } from "vitest"
import { createCommunityStore } from "./ui-store"

describe("pending reply identity", () => {
  it("preserves author identity through navigation and does not discard an identity update", () => {
    const store = createCommunityStore()
    const target = { id: "message", authorName: "Author", text: "@Author#1234 body" }
    store.actions.setPendingReply({ channelId: "destination", target })
    const withIdentity = { channelId: "destination", target: { ...target, authorId: "author" } }
    store.actions.setPendingReply(withIdentity)
    expect(store.get().pendingReply).toBe(withIdentity)
    const before = store.get()
    store.actions.setPendingReply({ ...withIdentity, target: { ...withIdentity.target } })
    expect(store.get()).toBe(before)
    store.actions.setPendingReply(null)
    expect(store.get().pendingReply).toBeNull()
  })

  it("toggles tasksPanelOpen idempotently and clears on reset", () => {
    const store = createCommunityStore()
    expect(store.get().tasksPanelOpen).toBe(false)

    store.actions.openTasksPanel()
    expect(store.get().tasksPanelOpen).toBe(true)
    const opened = store.get()
    store.actions.openTasksPanel()
    store.actions.setTasksPanelOpen(true)
    expect(store.get()).toBe(opened)

    store.actions.closeTasksPanel()
    expect(store.get().tasksPanelOpen).toBe(false)
    const closed = store.get()
    store.actions.closeTasksPanel()
    store.actions.setTasksPanelOpen(false)
    expect(store.get()).toBe(closed)

    store.actions.setTasksPanelOpen(true)
    expect(store.get().tasksPanelOpen).toBe(true)
    store.actions.reset()
    expect(store.get().tasksPanelOpen).toBe(false)
  })
})
