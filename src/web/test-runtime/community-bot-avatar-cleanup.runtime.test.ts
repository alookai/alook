/// <reference types="@cloudflare/vitest-plugin/types" />

import { env } from "cloudflare:workers"
import { afterEach, describe, expect, it } from "vitest"
import { createDb, queries } from "@alook/shared/db"
import { deleteCommunityMediaObjects } from "../src/lib/community/server/community-media-cleanup.server"
import { persistUploadedBotAvatar } from "../src/lib/community/server/bot-avatar-persistence.server"
import {
  buildBotAvatarKey,
  buildBotAvatarObjectKey,
  botAvatarUrl,
} from "../src/lib/community/storage"

const runtimeEnv = env as unknown as CloudflareEnv
const createdUsers: string[] = []
const createdMachines: string[] = []
const mediaKeys: string[] = []
const bugReportKeys: string[] = []

async function run(statement: string, ...bindings: unknown[]): Promise<void> {
  await runtimeEnv.DB.prepare(statement).bind(...bindings).run()
}

async function first<T>(statement: string, ...bindings: unknown[]): Promise<T | null> {
  return runtimeEnv.DB.prepare(statement).bind(...bindings).first<T>()
}

function stamp4(value: string): string {
  let hash = 0
  for (const char of value) hash = (hash * 31 + char.charCodeAt(0)) % 10_000
  return String(hash).padStart(4, "0")
}

async function seedOwner(): Promise<string> {
  const owner = `bac_owner_${crypto.randomUUID().replaceAll("-", "")}`
  createdUsers.push(owner)
  await run(
    "INSERT INTO user (id, email, name, discriminator) VALUES (?, ?, ?, ?)",
    owner,
    `${owner}@example.com`,
    owner,
    stamp4(owner),
  )
  return owner
}

async function seedMachine(ownerId: string): Promise<string> {
  const machine = `bac_machine_${crypto.randomUUID().replaceAll("-", "")}`
  createdMachines.push(machine)
  await run(
    `INSERT INTO community_machine
      (id, user_id, available_runtimes, created_at, updated_at)
      VALUES (?, ?, ?, '2026-08-24T00:00:00.000Z', '2026-08-24T00:00:00.000Z')`,
    machine,
    ownerId,
    JSON.stringify([{ id: "codex", status: "healthy" }]),
  )
  return machine
}

async function seedBot(
  ownerId: string,
  machineId: string,
  input: { image?: string | null; deletedAt?: string | null } = {},
): Promise<string> {
  const bot = `bac_bot_${crypto.randomUUID().replaceAll("-", "")}`
  createdUsers.push(bot)
  await run(
    `INSERT INTO user
      (id, email, name, discriminator, isBot, ownerUserId, image, deletedAt)
      VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
    bot,
    `${bot}@bots.alook.local`,
    bot,
    stamp4(bot),
    ownerId,
    input.image ?? null,
    input.deletedAt ?? null,
  )
  if (!input.deletedAt) {
    await run(
      `INSERT INTO community_bot_binding
        (user_id, machine_id, runtime, created_at)
        VALUES (?, ?, 'codex', '2026-08-24T00:00:00.000Z')`,
      bot,
      machineId,
    )
  }
  return bot
}

async function putMedia(key: string, value: string): Promise<void> {
  mediaKeys.push(key)
  await runtimeEnv.COMMUNITY_MEDIA.put(key, value)
}

afterEach(async () => {
  for (const key of mediaKeys.splice(0)) await runtimeEnv.COMMUNITY_MEDIA.delete(key)
  for (const key of bugReportKeys.splice(0)) await runtimeEnv.BUG_REPORTS.delete(key)
  for (const userId of createdUsers) {
    await runtimeEnv.DB.prepare("DELETE FROM community_bot_binding WHERE user_id = ?")
      .bind(userId)
      .run()
  }
  for (const machineId of createdMachines.splice(0)) {
    await runtimeEnv.DB.prepare("DELETE FROM community_machine WHERE id = ?")
      .bind(machineId)
      .run()
  }
  for (const userId of createdUsers.splice(0).reverse()) {
    await runtimeEnv.DB.prepare("DELETE FROM user WHERE id = ?").bind(userId).run()
  }
})

describe("bot avatar query and winner semantics in real D1", () => {
  it("returns only live bot id/image and exactly one scoped soft-delete winner", async () => {
    const owner = await seedOwner()
    const otherOwner = await seedOwner()
    const machine = await seedMachine(owner)
    const canonicalBot = await seedBot(owner, machine, {
      image: "/api/community/bots/placeholder/avatar",
    })
    await run(
      "UPDATE user SET image = ? WHERE id = ?",
      botAvatarUrl(canonicalBot),
      canonicalBot,
    )
    const deletedBot = await seedBot(owner, machine, {
      image: "/api/community/bots/deleted/avatar",
      deletedAt: "2026-08-24T00:00:00.000Z",
    })
    const human = `bac_human_${crypto.randomUUID().replaceAll("-", "")}`
    createdUsers.push(human)
    await run(
      "INSERT INTO user (id, email, name, discriminator, image) VALUES (?, ?, ?, ?, ?)",
      human,
      `${human}@example.com`,
      human,
      stamp4(human),
      botAvatarUrl(human),
    )

    const otherBot = await seedBot(owner, machine)
    const otherMachine = await seedMachine(otherOwner)
    const keys = [
      { id: crypto.randomUUID(), user: owner, bot: canonicalBot, machine, revoked: null },
      { id: crypto.randomUUID(), user: owner, bot: otherBot, machine, revoked: null },
      { id: crypto.randomUUID(), user: otherOwner, bot: canonicalBot, machine: otherMachine, revoked: null },
      { id: crypto.randomUUID(), user: owner, bot: canonicalBot, machine, revoked: "2026-01-01T00:00:00.000Z" },
    ]
    for (const key of keys) await run("INSERT INTO community_agent_runner_key(id,user_id,agent_id,machine_id,runner_key_hash,do_name,created_at,revoked_at) VALUES (?,?,?,?,?,?,?,?)", key.id, key.user, key.bot, key.machine, key.id, key.id, "2026-01-01T00:00:00.000Z", key.revoked)
    const db = createDb(runtimeEnv.DB)
    await expect(queries.communityBot.getLiveBotAvatar(db, canonicalBot)).resolves.toEqual({
      id: canonicalBot,
      image: botAvatarUrl(canonicalBot),
      avatarVersion: 0,
      avatarObjectKey: null,
    })
    await expect(queries.communityBot.getLiveBotAvatar(db, deletedBot)).resolves.toBeNull()
    await expect(queries.communityBot.getLiveBotAvatar(db, human)).resolves.toBeNull()
    await expect(queries.communityBot.getLiveBotAvatar(db, "missing")).resolves.toBeNull()
    await expect(queries.communityBot.softDeleteBot(db, canonicalBot, otherOwner)).resolves.toBe(false)

    for (const key of keys) expect(await first("SELECT revoked_at AS revoked FROM community_agent_runner_key WHERE id = ?", key.id)).toEqual({ revoked: key.revoked })

    const results = await Promise.all([
      queries.communityBot.softDeleteBot(db, canonicalBot, owner),
      queries.communityBot.softDeleteBot(db, canonicalBot, owner),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(await first("SELECT revoked_at AS revoked FROM community_agent_runner_key WHERE id = ?", keys[0].id)).toEqual({ revoked: expect.any(String) })
    for (const key of keys.slice(1)) expect(await first("SELECT revoked_at AS revoked FROM community_agent_runner_key WHERE id = ?", key.id)).toEqual({ revoked: key.revoked })
    await expect(queries.communityBot.softDeleteBot(db, canonicalBot, owner)).resolves.toBe(false)
    await expect(queries.communityBot.getLiveBotAvatar(db, canonicalBot)).resolves.toBeNull()
  })
})

describe("bot avatar D1 to R2 containment in real workerd", () => {
  it("publishes an immutable child and deletes only that winner plus its alias", async () => {
    const owner = await seedOwner()
    const machine = await seedMachine(owner)
    const bot = await seedBot(owner, machine)
    const unrelatedBot = await seedBot(owner, machine, { image: "avatar:beam-seed" })
    const botKey = buildBotAvatarKey(bot)
    const botObjectKey = buildBotAvatarObjectKey(bot, "upload-1")
    const userKey = `user-avatar/${bot}`
    const unrelatedBotKey = buildBotAvatarKey(unrelatedBot)
    const attachmentKey = `channel/runtime/${bot}/attachment.png`
    const serverIconKey = `server-icon/runtime-${bot}/icon`
    const bugKey = `bug-reports/${owner}/runtime-${bot}.ndjson.gz`
    for (const [key, value] of [
      [botKey, "bot"],
      [botObjectKey, "bot-object"],
      [userKey, "human"],
      [unrelatedBotKey, "other-bot"],
      [attachmentKey, "attachment"],
      [serverIconKey, "server-icon"],
    ] as const) {
      await putMedia(key, value)
    }
    bugReportKeys.push(bugKey)
    await runtimeEnv.BUG_REPORTS.put(bugKey, "diagnostic-sentinel")

    const db = createDb(runtimeEnv.DB)
    await expect(persistUploadedBotAvatar(db, runtimeEnv.COMMUNITY_MEDIA, {
      botId: bot,
      ownerId: owner,
      objectKey: botObjectKey,
    })).resolves.toEqual({
      kind: "persisted",
      avatarVersion: 1,
      avatarObjectKey: botObjectKey,
      previousObjectKey: null,
    })
    expect(await first<{
      image: string
      avatarVersion: number
      avatarObjectKey: string | null
    }>("SELECT image, avatarVersion, avatarObjectKey FROM user WHERE id = ?", bot))
      .toEqual({
        image: botAvatarUrl(bot),
        avatarVersion: 1,
        avatarObjectKey: botObjectKey,
      })

    const won = await queries.communityBot.softDeleteBot(db, bot, owner)
    expect(won).toBe(true)
    if (won) {
      await deleteCommunityMediaObjects(runtimeEnv.COMMUNITY_MEDIA, [botObjectKey, botKey])
    }

    expect(await runtimeEnv.COMMUNITY_MEDIA.get(botKey)).toBeNull()
    expect(await runtimeEnv.COMMUNITY_MEDIA.get(botObjectKey)).toBeNull()
    await expect((await runtimeEnv.COMMUNITY_MEDIA.get(userKey))!.text()).resolves.toBe("human")
    await expect((await runtimeEnv.COMMUNITY_MEDIA.get(unrelatedBotKey))!.text()).resolves.toBe("other-bot")
    await expect((await runtimeEnv.COMMUNITY_MEDIA.get(attachmentKey))!.text()).resolves.toBe("attachment")
    await expect((await runtimeEnv.COMMUNITY_MEDIA.get(serverIconKey))!.text()).resolves.toBe("server-icon")
    await expect((await runtimeEnv.BUG_REPORTS.get(bugKey))!.text()).resolves.toBe("diagnostic-sentinel")
  })

  it("inline-compensates an upload whose live D1 update loses to delete", async () => {
    const owner = await seedOwner()
    const machine = await seedMachine(owner)
    const bot = await seedBot(owner, machine)
    const botKey = buildBotAvatarObjectKey(bot, "late-upload")
    await queries.communityBot.softDeleteBot(createDb(runtimeEnv.DB), bot, owner)
    await putMedia(botKey, "late-upload")

    await expect(persistUploadedBotAvatar(createDb(runtimeEnv.DB), runtimeEnv.COMMUNITY_MEDIA, {
      botId: bot,
      ownerId: owner,
      objectKey: botKey,
    })).resolves.toEqual({ kind: "not_found" })
    expect(await runtimeEnv.COMMUNITY_MEDIA.get(botKey)).toBeNull()
  })
})
