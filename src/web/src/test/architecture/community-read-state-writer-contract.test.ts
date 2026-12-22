import { readdirSync, readFileSync } from "node:fs"
import { relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const repositoryRoot = fileURLToPath(new URL("../../../../../", import.meta.url))

function walkTypeScript(directory: string, files: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) walkTypeScript(path, files)
    else if (entry.name.endsWith(".ts")) files.push(path)
  }
  return files
}

function source(path: string): string {
  return readFileSync(resolve(repositoryRoot, path), "utf8")
}

describe("human account read-state writer contract", () => {
  it("has no sparse authority in production schema, snapshot, transport, or producer code", () => {
    const productionFiles = [
      ...walkTypeScript(resolve(repositoryRoot, "src/shared/src")),
      ...walkTypeScript(resolve(repositoryRoot, "src/api/src"))
        .filter((path) => !path.endsWith(".test.ts")),
      ...walkTypeScript(resolve(repositoryRoot, "src/web/src"))
        .filter((path) => !path.includes("/test/") && !path.endsWith(".test.ts")),
    ]
    const sparsePattern = /communityForumOpenerRead|forumOpenerReads|forum_opener_read|ForumOpenerRead/
    expect(productionFiles
      .filter((path) => sparsePattern.test(readFileSync(path, "utf8")))
      .map((path) => relative(repositoryRoot, path)))
      .toEqual([])
  })

  it("keeps every direct read-state writer in the reviewed allowlist", () => {
    const sharedSrc = resolve(repositoryRoot, "src/shared/src")
    const directWriters = walkTypeScript(sharedSrc)
      .filter((path) => !path.endsWith(".test.ts"))
      .filter((path) => /\.(?:insert|update|delete)\(\s*accountChannelCursor\s*\)/m.test(readFileSync(path, "utf8")))
      .map((path) => relative(repositoryRoot, path).replaceAll("\\", "/"))
      .sort()

    expect(directWriters).toEqual([
      "src/shared/src/community/kernel/append.ts",
      "src/shared/src/community/kernel/cursor.ts",
      "src/shared/src/db/queries/account-deletion.ts",
      "src/shared/src/db/queries/community/bot.ts",
      "src/shared/src/db/queries/community/forum-post-delete.ts",
      "src/shared/src/db/queries/community/message-delete.ts",
    ])
  })

  it("requires every human-capable writer and FK cascade to mint only bounded revisions", () => {
    const message = source("src/shared/src/db/queries/community/message.ts")
    const kernelAppend = source("src/shared/src/community/kernel/append.ts")
    expect(message).toContain('authorKind?: "human" | "bot"')
    expect(kernelAppend).toContain("communityReadStateRevision")
    expect(kernelAppend).toContain("buildAuthorCursorStatements")
    expect(kernelAppend).toContain("readStateRevision: revision")
    expect(message).not.toContain("hardDeleteMessage")
    expect(message).not.toContain("humanSnapshot")

    const notification = source("src/shared/src/db/queries/community/notification-setting.ts")
    expect(notification).toContain('actorKind: "human" | "bot"')
    expect(notification).toContain("advanceReadStateRevisionWhenBuilder")
    expect(notification).not.toContain("communityReadState")
    expect(notification).not.toContain("accountReadStateRowsBuilder")

    const forumDelete = source("src/shared/src/db/queries/community/forum-post-delete.ts")
    expect(forumDelete).toContain("advanceReadStateRevisionsForUsersBuilder")
    expect(forumDelete).not.toContain("accountReadStateRowsForUsersBuilder")
    expect(forumDelete).toContain("impactedHumansStable")
    expect(forumDelete).toContain("impactedMentions")
    expect(forumDelete).toContain("deleteForumPostAttempt(db, input, attempt + 1)")

    const cascadeDelete = source("src/shared/src/db/queries/community/delete-media.ts")
    expect(cascadeDelete).toContain("advanceReadStateRevisionsForUsersBuilder")
    expect(cascadeDelete).not.toContain("accountReadStateRowsForUsersBuilder")
    expect(cascadeDelete.match(/impactedHumansStable/g)?.length).toBeGreaterThanOrEqual(6)
    expect(cascadeDelete.match(/impactedMentions/g)?.length).toBeGreaterThanOrEqual(4)
    expect(cascadeDelete).toContain("deleteChannelWithMediaAttempt(db, input, attempt + 1)")
    expect(cascadeDelete).toContain("deleteServerWithMediaAttempt(db, input, attempt + 1)")

    const readState = source("src/shared/src/db/queries/community/read-state.ts")
    expect(readState).toContain("getAccountReadStateSnapshot")
    expect(readState).toContain("accountReadStateRowsBuilder(db, userId)")
    expect(readState).not.toContain("accountReadStateRowsForUsersBuilder")
  })

  it("keeps the sole browser read transport in the account coordinator only", () => {
    const webSourceRoot = resolve(repositoryRoot, "src/web/src")
    const transportPattern = /(?:\/api\/community\/channels\/\$\{[^}]+\}\/read(?!-)|["']\/api\/community\/channels\/["']\s*\+[^\n]+\+\s*["']\/read["'])/
    const owners = walkTypeScript(webSourceRoot)
      .filter((path) => !path.includes("/test/") && !path.endsWith(".test.ts"))
      .filter((path) => transportPattern.test(readFileSync(path, "utf8")))
      .map((path) => relative(repositoryRoot, path).replaceAll("\\", "/"))

    expect(owners).toEqual([
      "src/web/src/hooks/community/read-coordinator.ts",
    ])
  })

  it("keeps read and reservation projections in the existing native owners", () => {
    const webSourceRoot = resolve(repositoryRoot, "src/web/src")
    const owners = walkTypeScript(webSourceRoot)
      .filter((path) => !path.includes("/test/") && !path.endsWith(".test.ts"))
      .filter((path) => /\bclearAttentionScopeOptimistically\s*\(/.test(readFileSync(path, "utf8")))
      .map((path) => relative(repositoryRoot, path).replaceAll("\\", "/"))
      .sort()

    expect(owners).toEqual([
      "src/web/src/hooks/community/inbox-read-reservation.ts",
      "src/web/src/hooks/community/read-coordinator.ts",
      "src/web/src/lib/community-db/sync-attention.ts",
    ])
  })

  it("keeps type-specific access in the adapter and the post-auth read effect generic", () => {
    const itemFile = source("src/api/src/routes/channels/item.ts")
    const readStart = itemFile.indexOf('.put("/:id/read"')
    const readEnd = itemFile.indexOf('.get("/:id/threads"', readStart)
    expect(readStart).toBeGreaterThan(-1)
    expect(readEnd).toBeGreaterThan(readStart)
    const readHandler = itemFile.slice(readStart, readEnd)
    const postAuthorization = readHandler.slice(readHandler.indexOf("if (!auth.ok)"))
    expect(postAuthorization).not.toMatch(/channel\.type|visibilityIsDmParticipant|surface ===/)
    expect(readHandler).not.toContain("getLatestMessage")
    expect(readHandler).toContain("parseLastReadMessageId(body)")
    const parserStart = itemFile.indexOf("function parseLastReadMessageId(")
    const parserEnd = itemFile.indexOf("\n}\n", parserStart)
    expect(parserStart).toBeGreaterThan(-1)
    expect(parserEnd).toBeGreaterThan(parserStart)
    const readBodyParser = itemFile.slice(parserStart, parserEnd + 2)
    expect(readBodyParser).toContain('Object.keys(body).length !== 1')
    expect(readBodyParser).toContain('typeof body.lastReadMessageId !== "string"')
  })

  it("adapts forum cards into generic message rows and leaves navigation write-free", () => {
    const forumView = source("src/web/src/components/community/channels/forum/forum-view.tsx")
    const forumPostItem = source("src/web/src/components/community/channels/forum/forum-post-item.tsx")
    const forumSurface = source("src/web/src/components/community/channels/forum/forum-surface.tsx")
    expect(forumSurface).toContain("useTimelineReadObserver")
    expect(forumView).toContain("<ForumPostItem")
    expect(forumPostItem).toContain("data-msg-id={p.openerMessageId || undefined}")
    expect(forumSurface).toContain("channelId: forumChannelId")

    const thread = source("src/web/src/components/community/channels/thread-channel-surface.tsx")
    expect(thread).not.toContain("submitReadIntent")
    expect(thread).not.toContain("/read")
  })

  it("makes every production message door state the author kind explicitly", () => {
    const route = source("src/api/src/routes/channels/messages.ts")
    expect(route).toContain("handleBotSend(sendDeps, actor.userId, raw")
    expect(route).toContain('authorKind: "human"')
    expect(route).toContain("workThreadActor: actor")
    expect(route).toContain("return handleHumanSend(")
    const humanSender = source("src/api/src/services/message-send.ts")
    expect(humanSender.match(/authorKind: "human"/g)).toHaveLength(3)
    const botSender = source("src/api/src/services/message-send-bot.ts")
    expect(botSender).toContain('const authorKind = options.authorKind ?? "bot"')
    expect(botSender.match(/authorId: botUserId,\s+authorKind,/g)).toHaveLength(2)
    expect(botSender.match(/\.\.\.\(workThreadActor \|\| skipOwnerDmAlignment \? \{ skipAuthorWatermark: true \} : \{\}\),/g)).toHaveLength(2)

    const workThreadSystemEvent = source("src/api/src/services/work-thread-system-event.ts")
    expect(workThreadSystemEvent).toContain('authorKind: "human"')
    expect(workThreadSystemEvent).toContain("skipAuthorWatermark: true")

    const friendship = source("src/shared/src/db/queries/community/friendship.ts")
    expect(friendship.match(/authorKind: "bot"/g)).toHaveLength(2)
  })
})
