import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { QueryClient } from "@tanstack/react-query"
import ts from "typescript"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  type AccountAttentionSnapshot,
  type WorkThreadSummary,
} from "@alook/shared"
import { FORUM_SIDEBAR_ACTIVITY_WINDOW_MS } from "@alook/shared/community-forum-sidebar"
import { canonicalChannelMembershipRow, canonicalChannelRow } from "@/lib/community-db/schema"
import { communityKeys } from "@/lib/query-keys"
import { channelResourceFixture, serverResourceFixture } from "@/test/community-resource-fixtures"

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const CLOCK_SKEW_GUARDED_FILES = [
  "lib/community/work/work-unread-storage.ts",
  "lib/community-db/sync-attention.ts",
  "lib/community/work/local-work-events.ts",
  "lib/community/forum-sidebar-window.ts",
] as const

const EXPECTED_LAZY_WORK_HOOK_OWNERS = [
  { key: "work-draft", file: "components/community/work/work-draft-store.ts" },
  { key: "work-events", file: "lib/community/ws/work-events.ts" },
  { key: "work-prefs", file: "hooks/community/use-work-threads-prefs.ts" },
  { key: "work-stream", file: "stores/community/work-stream.ts" },
  { key: "ws-registry-pending", file: "lib/community/ws/registry.ts" },
] as const

const OWNER_ID = "user-clock-skew-1"
const STORAGE_KEY = `alook:work-threads:unread:${OWNER_ID}`
const SERVER_T0 = "2026-12-18T10:00:00.000Z"
const SERVER_T0_MS = Date.parse(SERVER_T0)
const SERVER_T_EARLIER = "2026-12-18T09:00:00.000Z"
const SERVER_T_NEXT = "2026-12-18T10:02:00.000Z"
const TEN_MINUTES_MS = 10 * 60 * 1000

type StoredUnread = { seenAt: Record<string, string>; unread: Record<string, true> }

function parseTs(relativeFile: string): ts.SourceFile {
  const fullPath = path.join(SRC_ROOT, relativeFile)
  const kind = relativeFile.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  return ts.createSourceFile(fullPath, readFileSync(fullPath, "utf8"), ts.ScriptTarget.Latest, true, kind)
}

function walkProductionTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "test" || entry.name === "test-fixtures") continue
      walkProductionTs(full, out)
      continue
    }
    if ((entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) && !entry.name.includes(".test.") && !entry.name.endsWith(".d.ts")) {
      out.push(path.relative(SRC_ROOT, full).replaceAll("\\", "/"))
    }
  }
  return out
}

function unwrapTsExpression(node: ts.Expression): ts.Expression {
  let current = node
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function findBareRefetchOnReconnectTrue(sf: ts.SourceFile): string[] {
  const violations: string[] = []
  function visit(node: ts.Node): void {
    if (ts.isPropertyAssignment(node)) {
      const propName = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : null
      if (propName === "refetchOnReconnect") {
        const init = unwrapTsExpression(node.initializer)
        if (init.kind === ts.SyntaxKind.TrueKeyword || (ts.isStringLiteral(init) && init.text === "always")) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
          violations.push(`refetchOnReconnect: ${init.getText(sf)} at line ${line + 1}`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

function findRawBrowserClockCalls(sf: ts.SourceFile): string[] {
  const violations: string[] = []
  function visit(node: ts.Node): void {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Date" && (!node.arguments || node.arguments.length === 0)) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
      violations.push(`new Date() at line ${line + 1}`)
    }
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === "Date"
      && node.expression.name.text === "now"
    ) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
      violations.push(`Date.now() at line ${line + 1}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

function stubWindowStorage(ownerId = OWNER_ID): Storage {
  const map = new Map<string, string>([["community:localStorageOwner", ownerId]])
  const storage: Storage = {
    get length() { return map.size },
    clear() { map.clear() },
    getItem(key: string) { return map.get(key) ?? null },
    key(index: number) { return [...map.keys()][index] ?? null },
    removeItem(key: string) { map.delete(key) },
    setItem(key: string, value: string) { map.set(key, String(value)) },
  }
  vi.stubGlobal("localStorage", storage)
  vi.stubGlobal("window", { localStorage: storage, addEventListener: vi.fn(), removeEventListener: vi.fn() })
  return storage
}

function readStored(storage: Storage): StoredUnread {
  return JSON.parse(storage.getItem(STORAGE_KEY) ?? "{}") as StoredUnread
}

function makeWorkThreadSummary(overrides: Partial<WorkThreadSummary> = {}): WorkThreadSummary {
  return {
    channelId: "wt_clock_1", title: "Clock Skew Thread", projectId: "proj_1", machineId: "mach_1",
    cwd: "~/work/alook", gitBranch: "main", runtime: "claude", model: null, effort: null,
    status: "running", activeTurnId: "wt_turn_1", lastError: null,
    lastMessageAt: SERVER_T0, createdAt: SERVER_T_EARLIER, updatedAt: SERVER_T0,
    ...overrides,
  }
}

function makeAttentionSnapshot(channelId: string, lastMessageAt: string | null, lastUnreadSeq: number): AccountAttentionSnapshot {
  return {
    scopes: [{
      scopeId: channelId, channelId, kind: "work_thread", serverId: null, parentChannelId: null,
      ordinaryUnread: true, passiveUnread: true, lastUnreadSeq, unreadCount: 1, lastAttentionSeq: null, attentionCount: 0,
    }],
    items: [], limit: 50, truncated: false,
    included: {
      servers: [], channels: [], dms: [], profiles: [], messages: [],
      workThreads: [{ channelId, projectId: "proj_1", machineId: "mach_1", title: channelId, status: "idle", lastMessageAt, lastUnreadSeq, unreadCount: 1, pendingInput: null }],
    },
    resources: {
      viewerId: OWNER_ID, servers: [], serverMemberships: [], profiles: [], messages: [],
      channels: [{
        id: channelId, type: "work_thread", serverId: null, categoryId: null, name: channelId, topic: "",
        parentChannelId: null, parentMessageId: null, creatorId: OWNER_ID, position: 0, archived: false,
        createdAt: SERVER_T_EARLIER, lastMessageAt, messageCount: lastUnreadSeq,
      }],
      memberships: [{ channelId, userId: OWNER_ID, relation: "access", source: "explicit" }],
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("work clock-skew static AST contract", () => {
  it("forbids raw browser new Date() and Date.now() calls in all four server-UTC comparison modules", () => {
    for (const file of CLOCK_SKEW_GUARDED_FILES) {
      expect(findRawBrowserClockCalls(parseTs(file)), `${file} must not use raw browser clock`).toEqual([])
    }
  })

  it("requires an explicit serverNowMs argument with no default initializer on forumSidebarWindowComplete", () => {
    const sf = parseTs("lib/community/forum-sidebar-window.ts")
    const fnDecl = sf.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === "forumSidebarWindowComplete")
    expect(fnDecl).toBeDefined()
    const serverNowParam = fnDecl!.parameters.find((p) => ts.isIdentifier(p.name) && p.name.text === "serverNowMs")
    expect(serverNowParam).toBeDefined()
    expect(serverNowParam!.questionToken).toBeUndefined()
    expect(serverNowParam!.initializer).toBeUndefined()
  })

  it("forbids bare refetchOnReconnect: true anywhere under hooks/community/** and lib/community/**", () => {
    const violations: string[] = []
    for (const dir of ["hooks/community", "lib/community"]) {
      for (const file of walkProductionTs(path.join(SRC_ROOT, dir))) {
        for (const hit of findBareRefetchOnReconnectTrue(parseTs(file))) {
          violations.push(`${file} :: ${hit}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it("rejects bare refetchOnReconnect: true / 'always' in negative fixtures and allows shouldRefetchCommunityQueryOnReconnect", () => {
    const bad = ts.createSourceFile(
      "fixture.ts",
      [
        "useQuery({ queryKey: ['a'], refetchOnReconnect: true })",
        "useQuery({ queryKey: ['b'], refetchOnReconnect: (true as const) })",
        "useQuery({ queryKey: ['c'], 'refetchOnReconnect': 'always' })",
      ].join("\n"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    )
    expect(findBareRefetchOnReconnectTrue(bad)).toEqual([
      "refetchOnReconnect: true at line 1",
      "refetchOnReconnect: true at line 2",
      "refetchOnReconnect: 'always' at line 3",
    ])

    const good = ts.createSourceFile(
      "fixture.ts",
      [
        "useQuery({ queryKey: ['a'], refetchOnReconnect: shouldRefetchCommunityQueryOnReconnect })",
        "useQuery({ queryKey: ['b'], refetchOnReconnect: false })",
      ].join("\n"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    )
    expect(findBareRefetchOnReconnectTrue(good)).toEqual([])
  })
})

describe("±10 minute client/server clock-skew behavioral contract", () => {
  for (const [label, skewMs] of [
    ["+10m fast browser clock", TEN_MINUTES_MS],
    ["-10m slow browser clock", -TEN_MINUTES_MS],
  ] as const) {
    describe(label, () => {
      beforeEach(() => {
        vi.useFakeTimers()
        vi.setSystemTime(SERVER_T0_MS + skewMs)
      })

      it("work-unread-storage never writes browser-clock seenAt, preserves unrelated read threads, and neither swallows nor resurrects unreads", async () => {
        const { applyWorkChannelsMarkedRead } = await import("@/lib/community/work/work-unread-storage")

        const withServerTs = applyWorkChannelsMarkedRead(
          { seenAt: { wt_1: SERVER_T_EARLIER }, unread: { wt_1: true } },
          ["wt_1"],
          { timestamps: new Map([["wt_1", SERVER_T0]]) },
        )
        expect(withServerTs).toEqual({ seenAt: { wt_1: SERVER_T0 }, unread: {} })
        expect(SERVER_T_NEXT > withServerTs!.seenAt.wt_1!).toBe(true)
        expect(SERVER_T0 > withServerTs!.seenAt.wt_1!).toBe(false)

        const withoutServerTs = applyWorkChannelsMarkedRead(
          { seenAt: { wt_null: SERVER_T_EARLIER }, unread: { wt_null: true } },
          ["wt_null"],
        )
        expect(withoutServerTs).toEqual({ seenAt: {}, unread: {} })

        const markAll = applyWorkChannelsMarkedRead(
          {
            seenAt: { wt_known: SERVER_T_EARLIER, wt_null_unread: SERVER_T_EARLIER, wt_already_read: SERVER_T_EARLIER },
            unread: { wt_known: true },
          },
          "all",
          { timestamps: new Map([["wt_known", SERVER_T0]]), rebaselineChannelIds: new Set(["wt_null_unread"]) },
        )
        expect(markAll).toEqual({
          seenAt: { wt_known: SERVER_T0, wt_already_read: SERVER_T_EARLIER },
          unread: {},
        })
        expect(SERVER_T_NEXT > markAll!.seenAt.wt_already_read!).toBe(true)
      })

      it("sync-attention mark-read, mark-all-read, and rollback never stamp browser-clock seenAt even when lastMessageAt is null", async () => {
        vi.resetModules()
        const storage = stubWindowStorage()
        storage.setItem(STORAGE_KEY, JSON.stringify({
          seenAt: { wt_with_ts: SERVER_T_EARLIER, wt_null_ts: SERVER_T_EARLIER, wt_unrelated: SERVER_T_EARLIER },
          unread: { wt_with_ts: true, wt_null_ts: true },
        }))

        const { createCommunityQueryOwner } = await import("@/test/community-query-owner")
        const {
          clearAttentionOptimistically,
          clearAttentionScopeOptimistically,
          ingestAttentionSnapshot,
          restoreAttentionOptimisticSnapshot,
        } = await import("@/lib/community-db/sync-attention")
        const { registry } = await createCommunityQueryOwner(OWNER_ID)

        ingestAttentionSnapshot(registry, makeAttentionSnapshot("wt_with_ts", SERVER_T0, 3))
        const singleWithTs = clearAttentionScopeOptimistically(registry, "wt_with_ts", 3)
        expect(readStored(storage).seenAt.wt_with_ts).toBe(SERVER_T0)
        expect(readStored(storage).unread.wt_with_ts).toBeUndefined()
        expect(SERVER_T_NEXT > readStored(storage).seenAt.wt_with_ts!).toBe(true)

        restoreAttentionOptimisticSnapshot(registry, singleWithTs)
        expect(readStored(storage).seenAt.wt_with_ts).toBe(SERVER_T_EARLIER)
        expect(readStored(storage).unread.wt_with_ts).toBe(true)

        ingestAttentionSnapshot(registry, makeAttentionSnapshot("wt_null_ts", null, 4))
        const singleNullTs = clearAttentionScopeOptimistically(registry, "wt_null_ts", 4)
        expect(readStored(storage).seenAt.wt_null_ts).toBeUndefined()
        expect(readStored(storage).unread.wt_null_ts).toBeUndefined()
        expect(readStored(storage).seenAt.wt_unrelated).toBe(SERVER_T_EARLIER)

        restoreAttentionOptimisticSnapshot(registry, singleNullTs)
        expect(readStored(storage).seenAt.wt_null_ts).toBe(SERVER_T_EARLIER)
        expect(readStored(storage).unread.wt_null_ts).toBe(true)

        clearAttentionOptimistically(registry)
        expect(readStored(storage).seenAt.wt_null_ts).toBeUndefined()
        expect(readStored(storage).unread.wt_null_ts).toBeUndefined()
        expect(readStored(storage).seenAt.wt_unrelated).toBe(SERVER_T_EARLIER)
      })

      it("local-work-events preserves server updatedAt and lastMessageAt on work:waiting_input and work:turn_done", async () => {
        vi.resetModules()
        const { handleLocalWorkFrame } = await import("@/lib/community/work/local-work-events")
        const { resetWorkStreamStore } = await import("@/stores/community/work-stream")
        resetWorkStreamStore()

        const queryClient = new QueryClient()
        queryClient.setQueryData(communityKeys.workThreads(), { projects: [], threads: [makeWorkThreadSummary()] })

        handleLocalWorkFrame({
          type: "work:waiting_input", channelId: "wt_clock_1", turnId: "wt_turn_1",
          pendingInput: {
            requestId: "req_1", turnId: "wt_turn_1", kind: "approval", title: "Proceed?",
            options: [{ id: "ok", label: "Approve", style: "primary" }], createdAt: SERVER_T0,
          },
        }, { queryClient })
        let cached = queryClient.getQueryData<{ threads: WorkThreadSummary[] }>(communityKeys.workThreads())?.threads[0]
        expect(cached).toMatchObject({ status: "waiting_input", updatedAt: SERVER_T0, lastMessageAt: SERVER_T0 })

        handleLocalWorkFrame({
          type: "work:turn_done", channelId: "wt_clock_1", turnId: "wt_turn_1",
          status: "completed", blocks: [{ kind: "text", text: "Done" }], finalText: "Done",
        }, { queryClient })
        cached = queryClient.getQueryData<{ threads: WorkThreadSummary[] }>(communityKeys.workThreads())?.threads[0]
        expect(cached).toMatchObject({ status: "idle", activeTurnId: null, updatedAt: SERVER_T0, lastMessageAt: SERVER_T0 })
        expect(SERVER_T_NEXT > cached!.lastMessageAt!).toBe(true)
        expect(SERVER_T_NEXT > cached!.updatedAt).toBe(true)
      })

      it("forumSidebarWindowComplete evaluates 72h thread expiry against explicit serverNowMs, immune to browser clock skew", async () => {
        const { forumSidebarWindowComplete } = await import("@/lib/community/forum-sidebar-window")
        const serverId = "srv_clock"
        const serverNowMs = Date.now() + (SERVER_T0_MS - Date.now())
        const baseWindow = { version: BUSINESS_SCHEMA_VERSION, accountId: OWNER_ID, serverId, parents: ["forum_1"], base: [], retained: null }
        const makeRows = (postId: string, lastMessageAt: string) => ({
          directory: { schemaVersion: BUSINESS_SCHEMA_VERSION, accountId: OWNER_ID, serverId, categoryIds: [], channelIds: ["forum_1"] },
          servers: [serverResourceFixture({ id: serverId, name: "Clock Server", discriminator: "0001", ownerId: OWNER_ID })],
          channels: [
            canonicalChannelRow(channelResourceFixture({ id: "forum_1", type: "forum", serverId })),
            canonicalChannelRow(channelResourceFixture({ id: postId, type: "thread", serverId, parentChannelId: "forum_1", parentMessageId: "missing_opener", lastMessageAt })),
          ],
          channelMemberships: [canonicalChannelMembershipRow(postId, OWNER_ID, "notify", { source: "spoke" })],
          messages: [],
        })

        // Active on server (+5m before 72h expiry) even when +10m browser clock says expired -> incomplete without opener
        const stillActiveAt = new Date(SERVER_T0_MS + 5 * 60 * 1000 - FORUM_SIDEBAR_ACTIVITY_WINDOW_MS).toISOString()
        expect(forumSidebarWindowComplete(baseWindow, makeRows("post_active", stillActiveAt), OWNER_ID, serverId, null, serverNowMs)).toBe(false)

        // Expired on server (-5m past 72h expiry) even when -10m browser clock says active -> complete without opener
        const alreadyExpiredAt = new Date(SERVER_T0_MS - 5 * 60 * 1000 - FORUM_SIDEBAR_ACTIVITY_WINDOW_MS).toISOString()
        expect(forumSidebarWindowComplete(baseWindow, makeRows("post_expired", alreadyExpiredAt), OWNER_ID, serverId, null, serverNowMs)).toBe(true)
      })
    })
  }
})

describe("lazy-loaded work lifecycle hooks cold-start contract (vi.resetModules)", () => {
  it("auto-discovers every registerWorkLifecycleHooks call site in production code so no lazy hook escapes cold-start tests", () => {
    const discovered: Array<{ key: string; file: string }> = []
    for (const file of walkProductionTs(SRC_ROOT)) {
      if (file === "lib/community/work/work-lifecycle-hooks.ts") continue
      const sf = parseTs(file)
      function visit(node: ts.Node): void {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "registerWorkLifecycleHooks") {
          const firstArg = node.arguments[0]
          discovered.push({ key: firstArg && ts.isStringLiteral(firstArg) ? firstArg.text : "<dynamic>", file })
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
    }
    discovered.sort((a, b) => a.key.localeCompare(b.key))
    expect(discovered).toEqual([...EXPECTED_LAZY_WORK_HOOK_OWNERS])
  })

  it("executes every WorkLifecycleHooks runner safely on cold start before any lazy hook owner is imported, with storage fallback and mid-flight rollback", async () => {
    vi.resetModules()
    const storage = stubWindowStorage()
    storage.setItem(STORAGE_KEY, JSON.stringify({ seenAt: { wt_cold: SERVER_T_EARLIER }, unread: { wt_cold: true } }))

    const hooks = await import("@/lib/community/work/work-lifecycle-hooks")
    const queryClient = new QueryClient()

    expect(() => hooks.runWorkAccountResetHooks(queryClient)).not.toThrow()
    expect(() => hooks.runWorkAccountResetHooks(null)).not.toThrow()
    expect(() => hooks.runWorkPruneChannelHooks(queryClient, "wt_cold")).not.toThrow()
    expect(() => hooks.runWorkMessagePersistedHooks(queryClient, { channelId: "wt_cold", clientNonce: "srv:work-turn:t_cold", createdAt: SERVER_T0 })).not.toThrow()
    expect(() => hooks.runWorkPrefsInvalidateHooks()).not.toThrow()

    const undo = hooks.runWorkChannelsMarkedReadHooks(["wt_cold"], new Map([["wt_cold", SERVER_T0]]))
    expect(typeof undo).toBe("function")
    expect(readStored(storage)).toEqual({ seenAt: { wt_cold: SERVER_T0 }, unread: {} })

    await import("@/hooks/community/use-work-threads-prefs")
    undo?.()
    expect(readStored(storage)).toEqual({ seenAt: { wt_cold: SERVER_T_EARLIER }, unread: { wt_cold: true } })
  })

  it("cleanly self-registers and executes every lazy work hook owner from a fresh vi.resetModules() module graph", async () => {
    // 1. work-draft
    vi.resetModules()
    stubWindowStorage()
    {
      const hooks = await import("@/lib/community/work/work-lifecycle-hooks")
      const draftMod = await import("@/components/community/work/work-draft-store")
      draftMod.openWorkDraft({ projectId: "proj_cold", machineId: "mach_cold", cwd: "~/cold", gitBranch: "main", runtime: "claude", model: "opus", effort: "high" })
      const revBefore = draftMod.getWorkDraftRevision()
      hooks.runWorkAccountResetHooks(null)
      expect(draftMod.getWorkDraftRevision()).toBe(revBefore + 1)
      expect(() => hooks.runWorkPrefsInvalidateHooks()).not.toThrow()
    }

    // 2. work-prefs
    vi.resetModules()
    {
      const storage = stubWindowStorage()
      storage.setItem(STORAGE_KEY, JSON.stringify({ seenAt: { wt_prefs: SERVER_T_EARLIER }, unread: { wt_prefs: true } }))
      const hooks = await import("@/lib/community/work/work-lifecycle-hooks")
      await import("@/hooks/community/use-work-threads-prefs")
      const undo = hooks.runWorkChannelsMarkedReadHooks(["wt_prefs"], new Map([["wt_prefs", SERVER_T0]]))
      expect(readStored(storage)).toEqual({ seenAt: { wt_prefs: SERVER_T0 }, unread: {} })
      undo?.()
      expect(readStored(storage)).toEqual({ seenAt: { wt_prefs: SERVER_T_EARLIER }, unread: { wt_prefs: true } })
      expect(() => hooks.runWorkPrefsInvalidateHooks()).not.toThrow()
      expect(() => hooks.runWorkAccountResetHooks(null)).not.toThrow()
    }

    // 3. work-stream
    vi.resetModules()
    {
      const hooks = await import("@/lib/community/work/work-lifecycle-hooks")
      const streamMod = await import("@/stores/community/work-stream")
      streamMod.startOptimisticWorkLiveTurn("wt_stream_cold", "turn_cold_1")
      expect(streamMod.getWorkLiveTurn("wt_stream_cold")?.turnId).toBe("turn_cold_1")
      hooks.runWorkAccountResetHooks(null)
      expect(streamMod.getWorkLiveTurn("wt_stream_cold")).toBeNull()
    }

    // 4. work-events
    vi.resetModules()
    {
      const hooks = await import("@/lib/community/work/work-lifecycle-hooks")
      const eventsMod = await import("@/lib/community/ws/work-events")
      const queryClient = new QueryClient()
      queryClient.setQueryData(communityKeys.workThreads(), {
        projects: [],
        threads: [makeWorkThreadSummary({ channelId: "wt_ev_cold", activeTurnId: "turn_ev_1", lastMessageAt: SERVER_T_EARLIER })],
      })
      hooks.runWorkMessagePersistedHooks(queryClient, { channelId: "wt_ev_cold", clientNonce: "srv:work-turn:turn_ev_1", createdAt: SERVER_T0 })
      const afterPersist = queryClient.getQueryData<{ threads: WorkThreadSummary[] }>(communityKeys.workThreads())?.threads[0]
      expect(afterPersist).toMatchObject({ status: "idle", lastMessageAt: SERVER_T0 })
      expect(eventsMod.hasPersistedWorkTurnMessage(queryClient, "wt_ev_cold", "turn_ev_1")).toBe(true)

      hooks.runWorkPruneChannelHooks(queryClient, "wt_ev_cold")
      expect(queryClient.getQueryData<{ threads: WorkThreadSummary[] }>(communityKeys.workThreads())?.threads).toEqual([])
      expect(() => hooks.runWorkAccountResetHooks(queryClient)).not.toThrow()
    }

    // 5. ws-registry-pending
    vi.resetModules()
    {
      const hooks = await import("@/lib/community/work/work-lifecycle-hooks")
      await import("@/lib/community/ws/registry")
      const queryClient = new QueryClient()
      expect(() => hooks.runWorkPruneChannelHooks(queryClient, "wt_reg_cold")).not.toThrow()
      expect(() => hooks.runWorkMessagePersistedHooks(queryClient, { channelId: "wt_reg_cold", clientNonce: "srv:work-turn:turn_reg_1", createdAt: SERVER_T0 })).not.toThrow()
      expect(() => hooks.runWorkAccountResetHooks(queryClient)).not.toThrow()
    }
  })
})
