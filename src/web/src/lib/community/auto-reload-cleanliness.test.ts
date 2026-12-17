import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import { createStore } from "@tanstack/store"
import { createMessageStreamStore } from "@/stores/community/message-stream-store"
import { createCommunityStore } from "@/stores/community/ui-store"
import { clearWorkThreadPromptRestores, enqueueWorkThreadPromptRestore, hasPendingWorkThreadPromptRestores } from "@/stores/community/work-prompt-restore"
import { isCommunityAccountCleanForAutoReload } from "./auto-reload-cleanliness"
import { retireCommunityAccount } from "./account-cache-lifecycle"
import { clearFailedForumTitleDraftWrites, forumTitleDraftKey, writeForumTitleDraft } from "./forum-title-draft"
import {
  appendComposerAttachmentSession,
  hasAnyComposerAttachmentSession,
  resetComposerAttachmentSessionsForTest,
  transferComposerAttachmentSession,
} from "./messages/composer-attachment-session"
import {
  buildPlainTextComposerDoc,
  clearComposerDraft,
  clearPendingComposerDrafts,
  draftStorageKey,
  hasUnsentComposerDrafts,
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
  it("reports clean when drafts, attachments, prompt restores, and outbox are empty", () => {
    const registry = makeRegistry()
    writeComposerDraft("acct-1:s1/c1", { type: "doc", content: [{ type: "paragraph" }] })
    expect(hasUnsentComposerDrafts()).toBe(false)
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(true)
  })

  it("blocks on inactive composer attachment scopes and on outbox entries after transfer", () => {
    const registry = makeRegistry()
    const file = new File(["hello"], "note.txt", { type: "text/plain" })
    appendComposerAttachmentSession("acct-1:s1/inactive-channel", [{ draftId: "d1", file }])
    expect(hasAnyComposerAttachmentSession()).toBe(true)
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(false)

    transferComposerAttachmentSession("acct-1:s1/inactive-channel")
    registry.runtime.messageStream.actions.accept(
      { kind: "channel", serverId: "s1", id: "c1" },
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
    expect(hasAnyComposerAttachmentSession()).toBe(false)
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(false)
  })

  it("blocks after a hidden draft flush fails even when pendingDrafts drains", () => {
    const failingStorage = createStorageMock({ failSet: true })
    vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: failingStorage, sessionStorage: createStorageMock() }))
    vi.stubGlobal("localStorage", failingStorage)

    scheduleComposerDraftWrite("acct-1:s1/c1", buildPlainTextComposerDoc("unsaved"))
    expect(hasUnsentComposerDrafts()).toBe(true)

    vi.advanceTimersByTime(500)
    expect(failingStorage.getItem(draftStorageKey("acct-1:s1/c1"))).toBeNull()
    expect(hasUnsentComposerDrafts()).toBe(true)

    clearComposerDraft("acct-1:s1/c1")
    expect(hasUnsentComposerDrafts()).toBe(false)
  })

  it("fails closed on unreadable localStorage, malformed JSON drafts, and pending work prompt restores", () => {
    const registry = makeRegistry()
    localStorage.setItem(draftStorageKey("acct-1:s1/c1"), "{not-json")
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(false)
    localStorage.clear()

    enqueueWorkThreadPromptRestore("w1", { text: "retry me" })
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(false)
    clearWorkThreadPromptRestores()
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(true)

    const denied = createStorageMock({ failRead: true })
    vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: denied }))
    vi.stubGlobal("localStorage", denied)
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(false)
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

  it("blocks on forum title sessionStorage draft, failed sessionStorage write, and unreadable sessionStorage", () => {
    const registry = makeRegistry()
    sessionStorage.setItem(forumTitleDraftKey("cha_forum_1"), "Title only")
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(false)
    sessionStorage.clear()
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(true)

    const failingSession = createStorageMock({ failSet: true })
    vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: createStorageMock(), sessionStorage: failingSession }))
    vi.stubGlobal("sessionStorage", failingSession)
    writeForumTitleDraft("cha_forum_1", "Unsaved title")
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(false)
    writeForumTitleDraft("cha_forum_1", "")
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(true)

    const deniedSession = createStorageMock({ failRead: true })
    vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: createStorageMock(), sessionStorage: deniedSession }))
    vi.stubGlobal("sessionStorage", deniedSession)
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(false)
  })

  it("blocks while cross-channel runtime.ui.pendingReply is set and clears once consumed", () => {
    const registry = makeRegistry()
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(true)
    registry.runtime.ui.actions.setPendingReply({
      channelId: "ch_target",
      target: { id: "msg_1", authorName: "Alice", text: "Hello" },
    } as Parameters<typeof registry.runtime.ui.actions.setPendingReply>[0])
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(false)
    registry.runtime.ui.actions.setPendingReply(null)
    expect(isCommunityAccountCleanForAutoReload(registry, hasPendingWorkThreadPromptRestores)).toBe(true)
  })
})
