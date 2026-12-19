import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import { createStore } from "@tanstack/store"
import { createMessageStreamStore } from "@/stores/community/message-stream-store"
import { createCommunityStore } from "@/stores/community/ui-store"
import { clearWorkThreadPromptRestores, enqueueWorkThreadPromptRestore, hasPendingWorkThreadPromptRestores } from "@/stores/community/work-prompt-restore"
import {
  isDocumentCleanForAutoUpdate,
  registerAutoReloadCleanlinessProbe,
  subscribeAutoReloadBlockerChanges,
} from "@/lib/service-worker/auto-reload-guard"
import { rememberWorkRuntimeDefaults } from "@/components/community/work/work-draft-store"
import { isCommunityAccountCleanForAutoReload } from "./auto-reload-cleanliness"
import { retireCommunityAccount } from "./account-cache-lifecycle"
import { clearFailedForumTitleDraftWrites, forumTitleDraftKey, writeForumTitleDraft } from "./forum-title-draft"
import {
  appendComposerAttachmentSession,
  clearComposerAttachmentSession,
  hasAnyComposerAttachmentSession,
  removeComposerAttachmentSessionFiles,
  resetComposerAttachmentSessionsForTest,
  transferComposerAttachmentSession,
} from "./messages/composer-attachment-session"
import {
  buildPlainTextComposerDoc,
  clearComposerDraft,
  clearPendingComposerDrafts,
  draftStorageKey,
  hasUnflushedComposerDrafts,
  scheduleComposerDraftWrite,
  writeComposerDraft,
} from "./messages/composer-draft"

function createStorageMock(options?: { failSet?: boolean; failRead?: boolean }) {
  const map = new Map<string, string>()
  return {
    get length() {
      if (options?.failRead) throw new Error("storage denied")
      return map.size
    },
    key: (index: number) => {
      if (options?.failRead) throw new Error("storage denied")
      return [...map.keys()][index] ?? null
    },
    getItem: (key: string) => {
      if (options?.failRead) throw new Error("storage denied")
      return map.get(key) ?? null
    },
    setItem: (key: string, value: string) => {
      if (options?.failSet) throw new Error("QuotaExceededError")
      map.set(key, value)
    },
    removeItem: (key: string) => {
      map.delete(key)
    },
    clear: () => map.clear(),
  }
}

function makeRegistry(accountId = "acct-1") {
  const messageStream = createMessageStreamStore()
  const ui = createCommunityStore()
  return {
    accountId,
    queryClient: new QueryClient(),
    runtime: {
      lifecycle: createStore({ active: true, generation: 1 }),
      transport: { send: null },
      messageStream,
      ui,
    },
  } as unknown as Parameters<typeof retireCommunityAccount>[0]
}

beforeEach(() => {
  vi.useFakeTimers()
  const storage = createStorageMock()
  const session = createStorageMock()
  const docEvents = new EventTarget()
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: storage, sessionStorage: session }))
  vi.stubGlobal("localStorage", storage)
  vi.stubGlobal("sessionStorage", session)
  vi.stubGlobal("document", Object.assign(docEvents, { visibilityState: "hidden" as DocumentVisibilityState }))
  resetComposerAttachmentSessionsForTest()
  clearPendingComposerDrafts()
  clearFailedForumTitleDraftWrites()
  clearWorkThreadPromptRestores()
})

afterEach(() => {
  resetComposerAttachmentSessionsForTest()
  clearPendingComposerDrafts()
  clearFailedForumTitleDraftWrites()
  clearWorkThreadPromptRestores()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("auto-reload cleanliness and retirement isolation", () => {
  it("stays clean with persisted composer drafts and flushes pending debounced drafts before checking", () => {
    const registry = makeRegistry()
    writeComposerDraft("acct-1:s1/c1", buildPlainTextComposerDoc("persisted draft survives reload"))
    expect(hasUnflushedComposerDrafts()).toBe(false)
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(true)

    scheduleComposerDraftWrite("acct-1:s1/c2", buildPlainTextComposerDoc("pending debounced draft"))
    expect(hasUnflushedComposerDrafts()).toBe(false)
    expect(localStorage.getItem(draftStorageKey("acct-1:s1/c2"))).toContain("pending debounced draft")
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(true)
  })

  it("blocks on inactive composer attachment scopes and on outbox entries after transfer, notifying on clean transitions", () => {
    const registry = makeRegistry()
    const notifications = vi.fn()
    const unsub = subscribeAutoReloadBlockerChanges(notifications)
    try {
      const file = new File(["hello"], "note.txt", { type: "text/plain" })
      appendComposerAttachmentSession("acct-1:s1/inactive-channel", [{ draftId: "d1", file }])
      expect(hasAnyComposerAttachmentSession()).toBe(true)
      expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(false)

      notifications.mockClear()
      transferComposerAttachmentSession("acct-1:s1/inactive-channel")
      expect(hasAnyComposerAttachmentSession()).toBe(false)
      expect(notifications).toHaveBeenCalledOnce()

      const scope = { kind: "channel" as const, serverId: "s1", id: "c1" }
      registry.runtime.messageStream.actions.accept(
        scope,
        {
          nonce: "n1",
          tempId: "tmp-1",
          localUploads: [],
          message: {
            id: "tmp-1",
            authorId: "acct-1",
            content: "sending",
            createdAt: new Date().toISOString(),
          },
        } as unknown as Parameters<typeof registry.runtime.messageStream.actions.accept>[1],
      )
      expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(false)

      notifications.mockClear()
      registry.runtime.messageStream.actions.dispatch(scope, {
        type: "postAck",
        nonce: "n1",
        message: {
          id: "msg-1",
          authorId: "acct-1",
          content: "sending",
          createdAt: new Date().toISOString(),
          clientNonce: "n1",
        } as never,
      })
      expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(true)
      expect(notifications).toHaveBeenCalledOnce()

      appendComposerAttachmentSession("acct-1:s1/c2", [{ draftId: "d2", file }])
      notifications.mockClear()
      removeComposerAttachmentSessionFiles("acct-1:s1/c2", ["d2"])
      expect(hasAnyComposerAttachmentSession()).toBe(false)
      expect(notifications).toHaveBeenCalledOnce()

      appendComposerAttachmentSession("acct-1:s1/c3", [{ draftId: "d3", file }])
      notifications.mockClear()
      clearComposerAttachmentSession("acct-1:s1/c3")
      expect(notifications).toHaveBeenCalledOnce()
    } finally {
      unsub()
    }
  })

  it("blocks after a draft flush fails and notifies once cleared", () => {
    const failingStorage = createStorageMock({ failSet: true })
    vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: failingStorage, sessionStorage: createStorageMock() }))
    vi.stubGlobal("localStorage", failingStorage)
    const notifications = vi.fn()
    const unsub = subscribeAutoReloadBlockerChanges(notifications)
    try {
      scheduleComposerDraftWrite("acct-1:s1/c1", buildPlainTextComposerDoc("unsaved"))
      expect(hasUnflushedComposerDrafts()).toBe(true)

      vi.advanceTimersByTime(500)
      expect(failingStorage.getItem(draftStorageKey("acct-1:s1/c1"))).toBeNull()
      expect(hasUnflushedComposerDrafts()).toBe(true)

      notifications.mockClear()
      clearComposerDraft("acct-1:s1/c1")
      expect(hasUnflushedComposerDrafts()).toBe(false)
      expect(notifications).toHaveBeenCalledOnce()
    } finally {
      unsub()
    }
  })

  it("blocks on pending work prompt restores and clears work-draft write failure blocker on next successful write", () => {
    const registry = makeRegistry()
    enqueueWorkThreadPromptRestore("w1", { text: "retry me" })
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(false)
    clearWorkThreadPromptRestores()
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(true)

    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const notifications = vi.fn()
    const unsub = subscribeAutoReloadBlockerChanges(notifications)
    try {
      const failingStorage = createStorageMock({ failSet: true })
      vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: failingStorage, sessionStorage: createStorageMock() }))
      vi.stubGlobal("localStorage", failingStorage)
      rememberWorkRuntimeDefaults("proj-1", { runtime: "claude", model: "opus", effort: "high" })
      expect(isDocumentCleanForAutoUpdate()).toBe(false)

      const healthyStorage = createStorageMock()
      vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: healthyStorage, sessionStorage: createStorageMock() }))
      vi.stubGlobal("localStorage", healthyStorage)
      notifications.mockClear()
      rememberWorkRuntimeDefaults("proj-1", { runtime: "claude", model: "opus", effort: "high" })
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
      expect(notifications).toHaveBeenCalledOnce()
    } finally {
      unsub()
      removeProbe()
    }
  })

  it("retireCommunityAccount preserves attachment sessions when clearAttachmentSessions is false and clears by default", () => {
    const file = new File(["img"], "photo.png", { type: "image/png" })
    appendComposerAttachmentSession("acct-1:s1/c1", [{ draftId: "d1", file }])

    const sameSchemaRegistry = makeRegistry("acct-1")
    retireCommunityAccount(sameSchemaRegistry, { clearLocalStorage: false, clearAttachmentSessions: false })
    expect(hasAnyComposerAttachmentSession()).toBe(true)

    const fullRetireRegistry = makeRegistry("acct-1")
    retireCommunityAccount(fullRetireRegistry)
    expect(hasAnyComposerAttachmentSession()).toBe(false)
  })

  it("allows persisted forum title sessionStorage draft while blocking only on failed sessionStorage writes", () => {
    const registry = makeRegistry()
    sessionStorage.setItem(forumTitleDraftKey("cha_forum_1"), "Title survives reload")
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(true)

    const notifications = vi.fn()
    const unsub = subscribeAutoReloadBlockerChanges(notifications)
    try {
      const failingSession = createStorageMock({ failSet: true })
      vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: createStorageMock(), sessionStorage: failingSession }))
      vi.stubGlobal("sessionStorage", failingSession)
      writeForumTitleDraft("cha_forum_1", "Unsaved title")
      expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(false)

      notifications.mockClear()
      writeForumTitleDraft("cha_forum_1", "")
      expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(true)
      expect(notifications).toHaveBeenCalledOnce()
    } finally {
      unsub()
    }
  })

  it("blocks while cross-channel runtime.ui.pendingReply is set and notifies when cleared to null", () => {
    const registry = makeRegistry()
    const notifications = vi.fn()
    const unsub = subscribeAutoReloadBlockerChanges(notifications)
    try {
      expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(true)
      registry.runtime.ui.actions.setPendingReply({
        channelId: "ch_target",
        target: { id: "msg_1", authorName: "Alice", text: "Hello" },
      } as Parameters<typeof registry.runtime.ui.actions.setPendingReply>[0])
      expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(false)

      notifications.mockClear()
      registry.runtime.ui.actions.setPendingReply(null)
      expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(true)
      expect(notifications).toHaveBeenCalledOnce()
    } finally {
      unsub()
    }
  })
})
