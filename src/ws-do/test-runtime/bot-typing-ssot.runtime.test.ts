/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test"
import { describe, expect, it } from "vitest"
import {
  BOT_ACTIVITY_PRESETS,
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_FOCUS_SET_EVENT,
  RUNNING_PRESETS,
  WS_EVENTS,
} from "@alook/shared"
import { sendRuntimeWsJson } from "../src/test/ws-frame-validator"

const runtimeEnv = env as unknown as {
  DB: D1Database
  RATE_LIMIT_DO: DurableObjectNamespace
  WS_DO: DurableObjectNamespace
}

const worker = (exports as unknown as {
  default: { fetch(request: Request): Promise<Response> }
}).default

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

type FrameCollector = {
  frames: Array<Record<string, unknown>>
  waitFor: (predicate: (frame: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>
  close: () => void
}

function attachCollector(ws: WebSocket): FrameCollector {
  const frames: Array<Record<string, unknown>> = []
  const waiters: Array<{
    predicate: (frame: Record<string, unknown>) => boolean
    resolve: (frame: Record<string, unknown>) => void
    reject: (err: Error) => void
    timer: ReturnType<typeof setTimeout>
  }> = []
  ws.addEventListener("message", (event) => {
    try {
      const parsed = JSON.parse(String(event.data)) as Record<string, unknown>
      frames.push(parsed)
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i]!
        if (w.predicate(parsed)) {
          clearTimeout(w.timer)
          waiters.splice(i, 1)
          w.resolve(parsed)
        }
      }
    } catch { }
  })
  return {
    frames,
    waitFor(predicate, timeoutMs = 4_000) {
      const existing = frames.find(predicate)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === resolve)
          if (idx >= 0) waiters.splice(idx, 1)
          reject(new Error(`Timed out waiting for WS frame. Received: ${JSON.stringify(frames)}`))
        }, timeoutMs)
        waiters.push({ predicate, resolve, reject, timer })
      })
    },
    close() {
      for (const w of waiters.splice(0)) {
        clearTimeout(w.timer)
        w.reject(new Error("WebSocket closed"))
      }
      try { ws.close(1000, "test done") } catch { }
    },
  }
}

async function seedUserAndSession(opts: {
  id: string
  name: string
  discriminator: string
  isBot?: boolean
  ownerUserId?: string | null
  sessionToken?: string
  statusEmoji?: string | null
  statusText?: string | null
}) {
  const now = new Date().toISOString()
  await runtimeEnv.DB.prepare(
    `INSERT INTO user (id, name, discriminator, email, emailVerified, isBot, ownerUserId, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`,
  ).bind(
    opts.id,
    opts.name,
    opts.discriminator,
    `${opts.id}@test.local`,
    opts.isBot ? 1 : 0,
    opts.ownerUserId ?? null,
    now,
    now,
  ).run()

  if (opts.statusEmoji !== undefined || opts.statusText !== undefined) {
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_user_profile (user_id, about_me, status_emoji, status_text)
       VALUES (?, '', ?, ?)`,
    ).bind(opts.id, opts.statusEmoji ?? null, opts.statusText ?? null).run()
  }

  if (opts.sessionToken) {
    await runtimeEnv.DB.prepare(
      `INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt)
       VALUES (?, ?, ?, '2099-01-01T00:00:00.000Z', ?, ?)`,
    ).bind(`sess_${opts.id}`, opts.sessionToken, opts.id, now, now).run()
  }
}

async function seedMachineAndCredential(opts: {
  machineId: string
  ownerUserId: string
  bearer: string
  status?: "online" | "offline"
}) {
  const now = new Date().toISOString()
  const hash = await sha256Hex(opts.bearer)
  const doName = hash.slice(0, 32)
  await runtimeEnv.DB.prepare(
    `INSERT INTO community_machine (id, user_id, hostname, display_name, status, last_seen_at, created_at, updated_at)
     VALUES (?, ?, 'test-host', 'Test Host', ?, ?, ?, ?)`,
  ).bind(opts.machineId, opts.ownerUserId, opts.status ?? "offline", now, now, now).run()
  await runtimeEnv.DB.prepare(
    `INSERT INTO community_machine_credential (id, machine_id, user_id, credential_hash, do_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(`cred_${opts.machineId}`, opts.machineId, opts.ownerUserId, hash, doName, now).run()
  return { hash, doName }
}

async function bindBotToMachine(botId: string, machineId: string) {
  const now = new Date().toISOString()
  await runtimeEnv.DB.prepare(
    `INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
     VALUES (?, ?, 'codex-cli', 1, ?)`,
  ).bind(botId, machineId, now).run()
}

async function seedServerAndChannel(opts: {
  serverId: string
  channelId: string
  ownerId: string
  memberIds: string[]
}) {
  const now = new Date().toISOString()
  await runtimeEnv.DB.prepare(
    `INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
     VALUES (?, ?, '0001', ?, ?)`,
  ).bind(opts.serverId, opts.serverId, opts.ownerId, now).run()
  await runtimeEnv.DB.prepare(
    `INSERT INTO community_channel (id, server_id, name, type, created_at)
     VALUES (?, ?, 'general', 'text', ?)`,
  ).bind(opts.channelId, opts.serverId, now).run()
  for (const userId of opts.memberIds) {
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at)
       VALUES (?, ?, ?, 'member', 0, ?)`,
    ).bind(`mem_${opts.serverId}_${userId}`, opts.serverId, userId, now).run()
  }
}

async function seedDmChannel(dmId: string, userA: string, userB: string) {
  const now = new Date().toISOString()
  await runtimeEnv.DB.prepare(
    `INSERT INTO community_channel (id, server_id, name, type, created_at)
     VALUES (?, NULL, NULL, 'dm', ?)`,
  ).bind(dmId, now).run()
  for (const userId of [userA, userB]) {
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_channel_member (channel_id, user_id, relation, added_at)
       VALUES (?, ?, 'access', ?)`,
    ).bind(dmId, userId, now).run()
  }
  await runtimeEnv.DB.prepare(
    `INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
     VALUES (?, ?, ?, 'accepted', ?, ?)`,
  ).bind(`fr_${dmId}`, userA, userB, now, now).run()
}

async function connectMachineWs(bearer: string): Promise<{ ws: WebSocket; collector: FrameCollector }> {
  const res = await worker.fetch(new Request("https://worker.test/ws", {
    headers: {
      Upgrade: "websocket",
      Authorization: `Bearer ${bearer}`,
    },
  }))
  expect(res.status).toBe(101)
  const ws = res.webSocket!
  ws.accept()
  const collector = attachCollector(ws)
  sendRuntimeWsJson(ws, {
    type: "ready",
    hostname: "test-host",
    platform: "darwin",
    arch: "arm64",
    osRelease: "24.0.0",
    daemonVersion: "0.1.92",
    capabilities: ["control-heartbeat-v1"],
    runtimeReport: [],
    runningAgents: [],
  })
  await new Promise((resolve) => setTimeout(resolve, 60))
  return { ws, collector }
}

async function connectUserWs(userId: string, sessionToken: string): Promise<{ ws: WebSocket; collector: FrameCollector }> {
  const res = await worker.fetch(new Request(`https://worker.test/ws?userId=${encodeURIComponent(userId)}`, {
    headers: { Upgrade: "websocket" },
  }))
  expect(res.status).toBe(101)
  const ws = res.webSocket!
  ws.accept()
  const collector = attachCollector(ws)
  sendRuntimeWsJson(ws, {
    type: "auth",
    token: sessionToken,
    communityContract: BUSINESS_SCHEMA_VERSION,
  })
  await collector.waitFor((f) => f.type === "auth.ok")
  return { ws, collector }
}

describe("Bot Typing & Running SSOT (real workerd + D1 + DO)", () => {
  it("Stateless wake broadcast: concurrent wake lights server channels + 1:1 DM with isBot=true and ttlMs=30_000", async () => {
    const suffix = crypto.randomUUID().slice(0, 8)
    const ownerId = `owner_${suffix}`
    const botId = `bot_${suffix}`
    const machineId = `mach_${suffix}`
    const serverId = `srv_${suffix}`
    const channelA = `chA_${suffix}`
    const dmB = `dmB_${suffix}`
    const channelC = `chC_${suffix}`
    const token = `tok_${suffix}`
    const bearer = `cmk_${suffix}1234567890abcdef`

    await seedUserAndSession({ id: ownerId, name: "Owner", discriminator: "1001", sessionToken: token })
    await seedUserAndSession({ id: botId, name: "HelperBot", discriminator: "3041", isBot: true, ownerUserId: ownerId })
    await seedMachineAndCredential({ machineId, ownerUserId: ownerId, bearer })
    await bindBotToMachine(botId, machineId)
    await seedServerAndChannel({ serverId, channelId: channelA, ownerId, memberIds: [ownerId, botId] })
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_channel (id, server_id, name, type, created_at)
       VALUES (?, ?, 'beta', 'text', ?)`,
    ).bind(channelC, serverId, new Date().toISOString()).run()
    await seedDmChannel(dmB, ownerId, botId)

    const machine = await connectMachineWs(bearer)
    const viewer = await connectUserWs(ownerId, token)

    try {
      // 1. Focus Channel A, 1:1 DM B, and Channel C and wait for focus registration to settle.
      sendRuntimeWsJson(viewer.ws, {
        type: COMMUNITY_FOCUS_SET_EVENT,
        serverId,
        channelIds: [channelA, dmB, channelC],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })
      await viewer.collector.waitFor(
        (f) => f.type === WS_EVENTS.PRESENCE_SNAPSHOT && f.scope === "server" && f.serverId === serverId,
      )

      // 2. Concurrent wake batch on Channel A, 1:1 DM B, and Channel C while machine is online.
      const wakeResp = await worker.fetch(new Request(`https://worker.test/community-machine/by-id/${machineId}/forward-agent-wake-batch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          commands: [
            {
              type: "agent:wake",
              agentId: botId,
              launchId: `wake_a_${suffix}`,
              config: { runtime: "codex-cli", agentName: "HelperBot", agentHandle: "@HelperBot#3041" },
              unreadNotice: { kind: "unread_notice", channel: "/Srv#0001/general", latestSeq: 1, channelId: channelA },
            },
            {
              type: "agent:wake",
              agentId: botId,
              launchId: `wake_b_${suffix}`,
              config: { runtime: "codex-cli", agentName: "HelperBot", agentHandle: "@HelperBot#3041" },
              unreadNotice: { kind: "unread_notice", channel: "/.dm/Owner#1001", latestSeq: 1, channelId: dmB },
            },
            {
              type: "agent:wake",
              agentId: botId,
              launchId: `wake_c_${suffix}`,
              config: { runtime: "codex-cli", agentName: "HelperBot", agentHandle: "@HelperBot#3041" },
              unreadNotice: { kind: "unread_notice", channel: "/Srv#0001/beta", latestSeq: 1, channelId: channelC },
            },
          ],
        }),
      }))
      expect(wakeResp.status).toBe(200)
      await expect(wakeResp.json()).resolves.toEqual({ attempted: 1, sent: 1 })

      for (const ch of [channelA, dmB, channelC]) {
        const startFrame = await viewer.collector.waitFor(
          (f) => f.type === WS_EVENTS.TYPING_START && f.channelId === ch && f.userId === botId,
        )
        expect(startFrame).toMatchObject({
          type: WS_EVENTS.TYPING_START,
          channelId: ch,
          userId: botId,
          name: "HelperBot",
          discriminator: "3041",
          ttlMs: 30_000,
        })
        expect(startFrame.isBot).toBeUndefined()
      }

      // 3. agent_activity(idle) broadcasts STATUS_UPDATE with idle preset (frontend derives extinguishment from state).
      sendRuntimeWsJson(machine.ws, {
        type: "agent_activity",
        agentId: botId,
        state: "idle",
      })
      const idleStatus = await viewer.collector.waitFor(
        (f) => f.type === WS_EVENTS.STATUS_UPDATE
          && f.userId === botId
          && f.statusEmoji === BOT_ACTIVITY_PRESETS.idle.emoji
          && f.statusText === BOT_ACTIVITY_PRESETS.idle.text,
      )
      expect(idleStatus.isBot).toBeUndefined()
    } finally {
      viewer.collector.close()
      machine.collector.close()
    }
  })

  it("Offline wake never lights up; machine disconnect clears D1 activity presets (preserving custom status) and broadcasts STATUS_UPDATE(null, null)", async () => {
    const suffix = crypto.randomUUID().slice(0, 8)
    const ownerId = `owner_${suffix}`
    const botPreset = `botP_${suffix}`
    const botCustom = `botC_${suffix}`
    const machineId = `mach_${suffix}`
    const serverId = `srv_${suffix}`
    const channelId = `ch_${suffix}`
    const token = `tok_${suffix}`
    const bearer = `cmk_${suffix}abcdef1234567890`

    await seedUserAndSession({ id: ownerId, name: "Owner", discriminator: "1002", sessionToken: token })
    await seedUserAndSession({
      id: botPreset,
      name: "PresetBot",
      discriminator: "2001",
      isBot: true,
      ownerUserId: ownerId,
      statusEmoji: BOT_ACTIVITY_PRESETS.idle.emoji,
      statusText: BOT_ACTIVITY_PRESETS.idle.text,
    })
    await seedUserAndSession({
      id: botCustom,
      name: "CustomBot",
      discriminator: "2002",
      isBot: true,
      ownerUserId: ownerId,
      statusEmoji: "🎧",
      statusText: "Owner custom status",
    })
    await seedMachineAndCredential({ machineId, ownerUserId: ownerId, bearer })
    await bindBotToMachine(botPreset, machineId)
    await bindBotToMachine(botCustom, machineId)
    await seedServerAndChannel({ serverId, channelId, ownerId, memberIds: [ownerId, botPreset, botCustom] })

    const viewer = await connectUserWs(ownerId, token)
    let machine: { ws: WebSocket; collector: FrameCollector } | null = null
    try {
      sendRuntimeWsJson(viewer.ws, {
        type: COMMUNITY_FOCUS_SET_EVENT,
        serverId,
        channelIds: [channelId],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })
      await viewer.collector.waitFor(
        (f) => f.type === WS_EVENTS.PRESENCE_SNAPSHOT && f.scope === "server" && f.serverId === serverId,
      )

      // 1. Offline wake (machine not connected) -> attempted=0 and zero TYPING_START broadcast.
      const offlineWake = await worker.fetch(new Request(`https://worker.test/community-machine/by-id/${machineId}/forward-agent-wake`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "agent:wake",
          agentId: botPreset,
          launchId: `wake_off_${suffix}`,
          config: { runtime: "codex-cli", agentName: "PresetBot", agentHandle: "@PresetBot#2001" },
          unreadNotice: { kind: "unread_notice", channel: "/Srv#0001/general", latestSeq: 1, channelId },
        }),
      }))
      await expect(offlineWake.json()).resolves.toEqual({ attempted: 0, sent: 0 })
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(viewer.collector.frames.filter((f) => f.type === WS_EVENTS.TYPING_START)).toEqual([])

      // 2. Connect machine, set PresetBot running, wake PresetBot in channel, then close machine WS.
      machine = await connectMachineWs(bearer)
      sendRuntimeWsJson(machine.ws, { type: "agent_activity", agentId: botPreset, state: "running" })
      const runningStatus = await viewer.collector.waitFor(
        (f) => f.type === WS_EVENTS.STATUS_UPDATE && f.userId === botPreset && f.statusEmoji !== BOT_ACTIVITY_PRESETS.idle.emoji,
      )
      expect(runningStatus.isBot).toBeUndefined()

      const onlineWake = await worker.fetch(new Request(`https://worker.test/community-machine/by-id/${machineId}/forward-agent-wake`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "agent:wake",
          agentId: botPreset,
          launchId: `wake_on_${suffix}`,
          config: { runtime: "codex-cli", agentName: "PresetBot", agentHandle: "@PresetBot#2001" },
          unreadNotice: { kind: "unread_notice", channel: "/Srv#0001/general", latestSeq: 2, channelId },
        }),
      }))
      await expect(onlineWake.json()).resolves.toEqual({ attempted: 1, sent: 1 })
      await viewer.collector.waitFor(
        (f) => f.type === WS_EVENTS.TYPING_START && f.channelId === channelId && f.userId === botPreset,
      )

      // 3. Disconnect machine -> clears PresetBot D1 status to null/null, broadcasts STATUS_UPDATE(null, null) + PRESENCE_UPDATE(false),
      //    and preserves CustomBot's custom status.
      viewer.collector.frames.length = 0
      machine.ws.close(1000, "disconnect")
      machine = null

      const disconnectCleared = await viewer.collector.waitFor(
        (f) => f.type === WS_EVENTS.STATUS_UPDATE && f.userId === botPreset && f.statusEmoji === null && f.statusText === null,
      )
      expect(disconnectCleared.isBot).toBeUndefined()
      await viewer.collector.waitFor(
        (f) => f.type === WS_EVENTS.PRESENCE_UPDATE && f.userId === botPreset && f.online === false,
      )

      const presetRow = await runtimeEnv.DB.prepare(
        "SELECT status_emoji, status_text FROM community_user_profile WHERE user_id = ?",
      ).bind(botPreset).first<{ status_emoji: string | null; status_text: string | null }>()
      expect(presetRow).toEqual({ status_emoji: null, status_text: null })

      const customRow = await runtimeEnv.DB.prepare(
        "SELECT status_emoji, status_text FROM community_user_profile WHERE user_id = ?",
      ).bind(botCustom).first<{ status_emoji: string | null; status_text: string | null }>()
      expect(customRow).toEqual({ status_emoji: "🎧", status_text: "Owner custom status" })
    } finally {
      viewer.collector.close()
      machine?.collector.close()
    }
  })

  it("Rule C: cold-entry PRESENCE_SNAPSHOT delivers scoped botStatuses for both direct and server scopes without cross-server leaks", async () => {
    const suffix = crypto.randomUUID().slice(0, 8)
    const ownerId = `owner_${suffix}`
    const owner2Id = `owner2_${suffix}`
    const botS1 = `botS1_${suffix}`
    const botS2 = `botS2_${suffix}`
    const botIdle = `botIdle_${suffix}`
    const machOnline = `machOn_${suffix}`
    const machOffline = `machOff_${suffix}`
    const srv1 = `srv1_${suffix}`
    const srv2 = `srv2_${suffix}`
    const ch1 = `ch1_${suffix}`
    const ch2 = `ch2_${suffix}`
    const token = `tok_${suffix}`

    await seedUserAndSession({ id: ownerId, name: "Owner", discriminator: "1003", sessionToken: token })
    await seedUserAndSession({ id: owner2Id, name: "Owner2", discriminator: "1004" })
    await seedUserAndSession({
      id: botS1,
      name: "BotS1",
      discriminator: "3001",
      isBot: true,
      ownerUserId: ownerId,
      statusEmoji: RUNNING_PRESETS[0]!.emoji,
      statusText: RUNNING_PRESETS[0]!.text,
    })
    await seedUserAndSession({
      id: botS2,
      name: "BotS2",
      discriminator: "3002",
      isBot: true,
      ownerUserId: ownerId,
      statusEmoji: RUNNING_PRESETS[1]!.emoji,
      statusText: RUNNING_PRESETS[1]!.text,
    })
    await seedUserAndSession({
      id: botIdle,
      name: "BotIdle",
      discriminator: "3003",
      isBot: true,
      ownerUserId: owner2Id,
      statusEmoji: BOT_ACTIVITY_PRESETS.idle.emoji,
      statusText: BOT_ACTIVITY_PRESETS.idle.text,
    })
    await seedMachineAndCredential({ machineId: machOnline, ownerUserId: ownerId, bearer: `cmk_on_${suffix}`, status: "online" })
    await seedMachineAndCredential({ machineId: machOffline, ownerUserId: owner2Id, bearer: `cmk_off_${suffix}`, status: "offline" })
    await bindBotToMachine(botS1, machOnline)
    await bindBotToMachine(botS2, machOnline)
    await bindBotToMachine(botIdle, machOffline)
    await seedServerAndChannel({ serverId: srv1, channelId: ch1, ownerId, memberIds: [ownerId, owner2Id, botS1, botIdle] })
    await seedServerAndChannel({ serverId: srv2, channelId: ch2, ownerId, memberIds: [ownerId, botS2] })
    // Accepted human friendship between ownerId and owner2Id: must NEVER appear in direct scopeUserIds (bots only).
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
       VALUES (?, ?, ?, 'accepted', ?, ?)`,
    ).bind(`fr_human_${suffix}`, ownerId, owner2Id, new Date().toISOString(), new Date().toISOString()).run()

    const viewer = await connectUserWs(ownerId, token)
    try {
      // 1. Direct presence snapshot on auth includes owned running bots + scopeUserIds.
      const directSnap = await viewer.collector.waitFor(
        (f) => f.type === WS_EVENTS.PRESENCE_SNAPSHOT && f.scope === "direct",
      ) as {
        onlineUserIds: string[]
        scopeUserIds: string[]
        botStatuses: Array<{ userId: string; statusEmoji: string | null; statusText: string | null }>
      }
      expect(new Set(directSnap.onlineUserIds)).toEqual(new Set([botS1, botS2]))
      expect(new Set(directSnap.scopeUserIds)).toEqual(new Set([botS1, botS2]))
      expect(directSnap.botStatuses).toEqual(expect.arrayContaining([
        { userId: botS1, statusEmoji: RUNNING_PRESETS[0]!.emoji, statusText: RUNNING_PRESETS[0]!.text },
        { userId: botS2, statusEmoji: RUNNING_PRESETS[1]!.emoji, statusText: RUNNING_PRESETS[1]!.text },
      ]))
      expect(directSnap.botStatuses).toHaveLength(2)

      // 2. Focus Server 1 -> server-scoped PRESENCE_SNAPSHOT includes BotS1 active & BotIdle in scopeUserIds, never leaks BotS2!
      sendRuntimeWsJson(viewer.ws, {
        type: COMMUNITY_FOCUS_SET_EVENT,
        serverId: srv1,
        channelIds: [ch1],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })
      const serverSnap = await viewer.collector.waitFor(
        (f) => f.type === WS_EVENTS.PRESENCE_SNAPSHOT && f.scope === "server" && f.serverId === srv1,
      ) as {
        onlineUserIds: string[]
        scopeUserIds: string[]
        botStatuses: Array<{ userId: string; statusEmoji: string | null; statusText: string | null }>
      }
      expect(serverSnap.onlineUserIds).toEqual([botS1])
      expect(new Set(serverSnap.scopeUserIds)).toEqual(new Set([botS1, botIdle]))
      expect(serverSnap.botStatuses).toEqual([
        { userId: botS1, statusEmoji: RUNNING_PRESETS[0]!.emoji, statusText: RUNNING_PRESETS[0]!.text },
      ])
    } finally {
      viewer.collector.close()
    }
  })

  it.each([11, BUSINESS_SCHEMA_VERSION - 1])("rejects v%i user sockets with the current contract in auth.error and closes", async version => {
    const suffix = crypto.randomUUID().slice(0, 8)
    const userId = `u_v${version}_${suffix}`
    const token = `tok_v${version}_${suffix}`
    await seedUserAndSession({ id: userId, name: `LegacyUser${version}`, discriminator: "1111", sessionToken: token })

    const res = await worker.fetch(new Request(`https://worker.test/ws?userId=${encodeURIComponent(userId)}`, {
      headers: { Upgrade: "websocket" },
    }))
    expect(res.status).toBe(101)
    const ws = res.webSocket!
    ws.accept()
    const collector = attachCollector(ws)
    let closeCode: number | null = null
    const closed = new Promise<void>((resolve) => {
      ws.addEventListener("close", (event) => {
        closeCode = event.code
        resolve()
      })
    })
    try {
      sendRuntimeWsJson(ws, {
        type: "auth",
        token,
        communityContract: version,
      }, { allowInvalid: version !== BUSINESS_SCHEMA_VERSION })
      const errFrame = await collector.waitFor((f) => f.type === "auth.error")
      expect(errFrame).toMatchObject({
        type: "auth.error",
        communityContract: BUSINESS_SCHEMA_VERSION,
      })
      expect(errFrame.communityContract).toBeGreaterThan(version)
      await closed
      expect(closeCode).toBe(1008)
    } finally {
      collector.close()
    }
  })

  it("direct PRESENCE_SNAPSHOT includes deactivated owned bots in scopeUserIds without marking them online or running", async () => {
    const suffix = crypto.randomUUID().slice(0, 8)
    const ownerId = `own_f12_${suffix}`
    const botActive = `bot_act_${suffix}`
    const botInactive = `bot_inact_${suffix}`
    const machId = `mach_f12_${suffix}`
    const token = `tok_f12_${suffix}`

    await seedUserAndSession({ id: ownerId, name: "OwnerF12", discriminator: "4001", sessionToken: token })
    await seedUserAndSession({
      id: botActive,
      name: "ActiveBot",
      discriminator: "4002",
      isBot: true,
      ownerUserId: ownerId,
      statusEmoji: RUNNING_PRESETS[0]!.emoji,
      statusText: RUNNING_PRESETS[0]!.text,
    })
    await seedUserAndSession({
      id: botInactive,
      name: "InactiveBot",
      discriminator: "4003",
      isBot: true,
      ownerUserId: ownerId,
      statusEmoji: RUNNING_PRESETS[0]!.emoji,
      statusText: RUNNING_PRESETS[0]!.text,
    })
    await seedMachineAndCredential({ machineId: machId, ownerUserId: ownerId, bearer: `cmk_f12_${suffix}`, status: "online" })
    await bindBotToMachine(botActive, machId)
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
       VALUES (?, ?, 'codex-cli', 0, ?)`,
    ).bind(botInactive, machId, new Date().toISOString()).run()

    const viewer = await connectUserWs(ownerId, token)
    try {
      const directSnap = await viewer.collector.waitFor(
        (f) => f.type === WS_EVENTS.PRESENCE_SNAPSHOT && f.scope === "direct",
      ) as {
        onlineUserIds: string[]
        scopeUserIds: string[]
        botStatuses: Array<{ userId: string }>
      }
      expect(new Set(directSnap.scopeUserIds)).toEqual(new Set([botActive, botInactive]))
      expect(directSnap.onlineUserIds).toEqual([botActive])
      expect(directSnap.botStatuses.map((b) => b.userId)).toEqual([botActive])
    } finally {
      viewer.collector.close()
    }
  })

  it("Group DM/thread wake-typing, unauthorized viewer isolation, removed legacy agent_typing ignored, and DO alarm heartbeat expiry", async () => {
    const suffix = crypto.randomUUID().slice(0, 8)
    const ownerId = `own_f15_${suffix}`
    const intruderId = `intr_${suffix}`
    const botId = `bot_f15_${suffix}`
    const machId = `mach_f15_${suffix}`
    const srvId = `srv_f15_${suffix}`
    const chParent = `ch_par_${suffix}`
    const chThread = `ch_thr_${suffix}`
    const chGroupDm = `ch_gdm_${suffix}`
    const ownerToken = `tok_own_${suffix}`
    const intruderToken = `tok_intr_${suffix}`
    const bearer = `cmk_f15_${suffix}1234567890abcdef`
    const now = new Date().toISOString()

    await seedUserAndSession({ id: ownerId, name: "OwnerF15", discriminator: "5001", sessionToken: ownerToken })
    await seedUserAndSession({ id: intruderId, name: "Intruder", discriminator: "5002", sessionToken: intruderToken })
    await seedUserAndSession({
      id: botId,
      name: "WorkerBot",
      discriminator: "5003",
      isBot: true,
      ownerUserId: ownerId,
      statusEmoji: RUNNING_PRESETS[0]!.emoji,
      statusText: RUNNING_PRESETS[0]!.text,
    })
    const { doName } = await seedMachineAndCredential({ machineId: machId, ownerUserId: ownerId, bearer })
    await bindBotToMachine(botId, machId)
    await seedServerAndChannel({ serverId: srvId, channelId: chParent, ownerId, memberIds: [ownerId, botId] })
    // Side thread + group DM
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_channel (id, server_id, parent_channel_id, name, type, created_at)
       VALUES (?, ?, ?, 'side-thread', 'thread', ?), (?, NULL, NULL, 'squad', 'group_dm', ?)`,
    ).bind(chThread, srvId, chParent, now, chGroupDm, now).run()
    for (const userId of [ownerId, botId]) {
      await runtimeEnv.DB.prepare(
        `INSERT INTO community_channel_member (channel_id, user_id, relation, added_at)
         VALUES (?, ?, 'notify', ?), (?, ?, 'access', ?)`,
      ).bind(chThread, userId, now, chGroupDm, userId, now).run()
    }

    const machine = await connectMachineWs(bearer)
    const owner = await connectUserWs(ownerId, ownerToken)
    const intruder = await connectUserWs(intruderId, intruderToken)
    try {
      // 1. Unauthorized intruder focuses chParent, chThread, and chGroupDm -> receives zero typing frames.
      sendRuntimeWsJson(intruder.ws, {
        type: COMMUNITY_FOCUS_SET_EVENT,
        serverId: srvId,
        channelIds: [chParent, chThread, chGroupDm],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })
      // Owner focuses chThread and chGroupDm.
      sendRuntimeWsJson(owner.ws, {
        type: COMMUNITY_FOCUS_SET_EVENT,
        serverId: srvId,
        channelIds: [chThread, chGroupDm],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })
      await owner.collector.waitFor(
        (f) => f.type === WS_EVENTS.PRESENCE_SNAPSHOT && f.scope === "server" && f.serverId === srvId,
      )

      // 2. Wake bot on both thread and group_dm -> owner sees TYPING_START in both; intruder sees NOTHING.
      const wakeBatch = await worker.fetch(new Request(`https://worker.test/community-machine/by-id/${machId}/forward-agent-wake-batch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          commands: [
            {
              type: "agent:wake",
              agentId: botId,
              launchId: "l_thr",
              config: { runtime: "codex-cli", agentName: "ExpiryBot", agentHandle: "@ExpiryBot#5003" },
              unreadNotice: { kind: "unread_notice", channel: "/srv/thr", channelId: chThread, latestSeq: 1 },
            },
            {
              type: "agent:wake",
              agentId: botId,
              launchId: "l_gdm",
              config: { runtime: "codex-cli", agentName: "ExpiryBot", agentHandle: "@ExpiryBot#5003" },
              unreadNotice: { kind: "unread_notice", channel: `/.group/${chGroupDm}`, channelId: chGroupDm, latestSeq: 1 },
            },
          ],
        }),
      }))
      expect(wakeBatch.status).toBe(200)
      const thrTyping = await owner.collector.waitFor((f) => f.type === WS_EVENTS.TYPING_START && f.channelId === chThread && f.userId === botId)
      const gdmTyping = await owner.collector.waitFor((f) => f.type === WS_EVENTS.TYPING_START && f.channelId === chGroupDm && f.userId === botId)
      expect(thrTyping.isBot).toBeUndefined()
      expect(gdmTyping.isBot).toBeUndefined()
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(intruder.collector.frames.filter((f) => f.type === WS_EVENTS.TYPING_START)).toEqual([])

      // 3. Removed legacy daemon agent_typing / agent_typing_stop frames are ignored (zero typing fan-out).
      owner.collector.frames.length = 0
      sendRuntimeWsJson(
        machine.ws,
        { type: "agent_typing", agentId: botId, channelId: chThread },
        { allowInvalid: true },
      )
      sendRuntimeWsJson(
        machine.ws,
        { type: "agent_typing_stop", agentId: botId, channelId: chThread },
        { allowInvalid: true },
      )
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(owner.collector.frames.filter((f) => f.type === WS_EVENTS.TYPING_START || f.type === WS_EVENTS.TYPING_STOP)).toEqual([])

      // 4. DO alarm() heartbeat expiry clears D1 activity preset and broadcasts STATUS_UPDATE(null, null).
      const machineStub = runtimeEnv.WS_DO.get(runtimeEnv.WS_DO.idFromName(`community-machine:${doName}`))
      await runtimeEnv.DB.prepare(
        `UPDATE community_user_profile SET status_emoji = ?, status_text = ? WHERE user_id = ?`,
      ).bind(RUNNING_PRESETS[0]!.emoji, RUNNING_PRESETS[0]!.text, botId).run()
      owner.collector.frames.length = 0

      await runInDurableObject(machineStub, async (_instance, state) => {
        for (const sock of state.getWebSockets()) {
          const att = sock.deserializeAttachment() as Record<string, unknown> | null
          if (att?.type === "community-machine") {
            sock.serializeAttachment({ ...att, lastHeartbeatAckAt: Date.now() - 180_000 })
          }
        }
      })
      await runDurableObjectAlarm(machineStub)

      const clearedStatus = await owner.collector.waitFor(
        (f) => f.type === WS_EVENTS.STATUS_UPDATE && f.userId === botId && f.statusEmoji === null && f.statusText === null,
      )
      expect(clearedStatus.statusEmoji).toBeNull()
      expect(clearedStatus.isBot).toBeUndefined()
      const profileRow = await runtimeEnv.DB.prepare(
        `SELECT status_emoji, status_text FROM community_user_profile WHERE user_id = ?`,
      ).bind(botId).first<{ status_emoji: string | null; status_text: string | null }>()
      expect(profileRow).toEqual({ status_emoji: null, status_text: null })
    } finally {
      machine.collector.close()
      owner.collector.close()
      intruder.collector.close()
    }
  })

  it("Hidden bot owner-only TYPING_START unicast: owner sees typing in readable hidden server & Group DM channels, stranger sees 0, unattended private & non-member Group DM send 0 to everyone", async () => {
    const suffix = crypto.randomUUID().slice(0, 8)
    const ownerId = `owner_hid_${suffix}`
    const strangerId = `stranger_hid_${suffix}`
    const botId = `bot_hid_${suffix}`
    const machId = `mach_hid_${suffix}`
    const srvHidden = `srv_hid_${suffix}`
    const chPub = `ch_pub_${suffix}`
    const catPriv = `cat_priv_${suffix}`
    const chPrivUnattended = `ch_priv_un_${suffix}`
    const chPrivWithOwner = `ch_priv_ok_${suffix}`
    const gdmWithOwner = `gdm_own_${suffix}`
    const gdmNoOwner = `gdm_no_${suffix}`
    const ownerToken = `tok_own_hid_${suffix}`
    const strangerToken = `tok_str_hid_${suffix}`
    const bearer = `cmk_hid_${suffix}1234567890abcdef`
    const now = new Date().toISOString()

    await seedUserAndSession({ id: ownerId, name: "OwnerHid", discriminator: "6001", sessionToken: ownerToken })
    await seedUserAndSession({ id: strangerId, name: "StrangerHid", discriminator: "6002", sessionToken: strangerToken })
    await seedUserAndSession({
      id: botId,
      name: "StealthBot",
      discriminator: "6003",
      isBot: true,
      ownerUserId: ownerId,
    })
    await seedMachineAndCredential({ machineId: machId, ownerUserId: ownerId, bearer })
    await bindBotToMachine(botId, machId)

    // Hidden server (`hide_my_bots = 1`, `allow_bot_in_private_without_owner = 1` for owner).
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
       VALUES (?, ?, '6001', ?, ?)`,
    ).bind(srvHidden, srvHidden, strangerId, now).run()
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, allow_bot_in_private_without_owner, joined_at)
       VALUES (?, ?, ?, 'member', 1, 1, ?), (?, ?, ?, 'owner', 1, 0, ?), (?, ?, ?, 'member', 1, 0, ?)`,
    ).bind(
      `m_own_${suffix}`, srvHidden, ownerId, now,
      `m_str_${suffix}`, srvHidden, strangerId, now,
      `m_bot_${suffix}`, srvHidden, botId, now,
    ).run()
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_category (id, server_id, name, position, private, creator_id)
       VALUES (?, ?, 'Secret', 1, 1, ?)`,
    ).bind(catPriv, srvHidden, strangerId).run()
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_channel (id, server_id, category_id, name, type, creator_id, created_at)
       VALUES (?, ?, NULL, 'general', 'text', ?, ?),
              (?, ?, ?, 'secret-no-owner', 'text', ?, ?),
              (?, ?, ?, 'secret-with-owner', 'text', ?, ?),
              (?, NULL, NULL, 'gdm-with-owner', 'group_dm', ?, ?),
              (?, NULL, NULL, 'gdm-no-owner', 'group_dm', ?, ?)`,
    ).bind(
      chPub, srvHidden, strangerId, now,
      chPrivUnattended, srvHidden, catPriv, strangerId, now,
      chPrivWithOwner, srvHidden, catPriv, strangerId, now,
      gdmWithOwner, ownerId, now,
      gdmNoOwner, strangerId, now,
    ).run()
    await runtimeEnv.DB.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
       VALUES (?, ?, ?, 'access', ?), (?, ?, ?, 'access', ?),
              (?, ?, ?, 'access', ?), (?, ?, ?, 'access', ?), (?, ?, ?, 'access', ?),
              (?, ?, ?, 'access', ?), (?, ?, ?, 'access', ?), (?, ?, ?, 'access', ?),
              (?, ?, ?, 'access', ?), (?, ?, ?, 'access', ?)`,
    ).bind(
      `cm_1_${suffix}`, chPrivUnattended, strangerId, now,
      `cm_2_${suffix}`, chPrivUnattended, botId, now,
      `cm_3_${suffix}`, chPrivWithOwner, strangerId, now,
      `cm_4_${suffix}`, chPrivWithOwner, ownerId, now,
      `cm_5_${suffix}`, chPrivWithOwner, botId, now,
      `cm_6_${suffix}`, gdmWithOwner, ownerId, now,
      `cm_7_${suffix}`, gdmWithOwner, strangerId, now,
      `cm_8_${suffix}`, gdmWithOwner, botId, now,
      `cm_9_${suffix}`, gdmNoOwner, strangerId, now,
      `cm_10_${suffix}`, gdmNoOwner, botId, now,
    ).run()

    const machine = await connectMachineWs(bearer)
    const owner = await connectUserWs(ownerId, ownerToken)
    const stranger = await connectUserWs(strangerId, strangerToken)
    try {
      // Stranger focuses ALL 5 channels (it has read access to all 5!).
      sendRuntimeWsJson(stranger.ws, {
        type: COMMUNITY_FOCUS_SET_EVENT,
        serverId: srvHidden,
        channelIds: [chPub, chPrivUnattended, chPrivWithOwner, gdmWithOwner],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })
      sendRuntimeWsJson(owner.ws, {
        type: COMMUNITY_FOCUS_SET_EVENT,
        serverId: srvHidden,
        channelIds: [chPub, chPrivWithOwner, gdmWithOwner],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })
      await Promise.all([
        stranger.collector.waitFor((f) => f.type === WS_EVENTS.PRESENCE_SNAPSHOT && f.scope === "server" && f.serverId === srvHidden),
        owner.collector.waitFor((f) => f.type === WS_EVENTS.PRESENCE_SNAPSHOT && f.scope === "server" && f.serverId === srvHidden),
      ])

      const wakeResp = await worker.fetch(new Request(`https://worker.test/community-machine/by-id/${machId}/forward-agent-wake-batch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          commands: [chPub, chPrivWithOwner, chPrivUnattended, gdmWithOwner, gdmNoOwner].map((channelId, i) => ({
            type: "agent:wake",
            agentId: botId,
            launchId: `l_hid_${i}_${suffix}`,
            config: { runtime: "codex-cli", agentName: "StealthBot", agentHandle: "@StealthBot#6003" },
            unreadNotice: { kind: "unread_notice", channel: `/ch/${channelId}`, channelId, latestSeq: 1 },
          })),
        }),
      }))
      expect(wakeResp.status).toBe(200)

      // Owner receives unicast TYPING_START for all 3 readable hidden channels (no isBot on wire).
      for (const ch of [chPub, chPrivWithOwner, gdmWithOwner]) {
        const frame = await owner.collector.waitFor(
          (f) => f.type === WS_EVENTS.TYPING_START && f.channelId === ch && f.userId === botId,
        )
        expect(frame).toMatchObject({
          type: WS_EVENTS.TYPING_START,
          channelId: ch,
          userId: botId,
          name: "StealthBot",
          discriminator: "6003",
          ttlMs: 30_000,
        })
        expect(frame.isBot).toBeUndefined()
      }

      // Give any stray frames time to arrive, then assert strict zero-leak invariants.
      await new Promise((resolve) => setTimeout(resolve, 80))

      // Owner NEVER receives TYPING_START for unattended private channel or Group DM without owner!
      const ownerTypingChannels = owner.collector.frames
        .filter((f) => f.type === WS_EVENTS.TYPING_START)
        .map((f) => f.channelId)
      expect(ownerTypingChannels).not.toContain(chPrivUnattended)
      expect(ownerTypingChannels).not.toContain(gdmNoOwner)

      // Stranger receives ZERO TYPING_START frames across ALL 5 hidden channels!
      expect(stranger.collector.frames.filter((f) => f.type === WS_EVENTS.TYPING_START)).toEqual([])
    } finally {
      machine.collector.close()
      owner.collector.close()
      stranger.collector.close()
    }
  })

  it("webSocketError marks machine offline, clears presets, and fans out offline presence in workerd", async () => {
    const suffix = crypto.randomUUID().slice(0, 8)
    const ownerId = `owner_err_${suffix}`
    const botId = `bot_err_${suffix}`
    const machId = `mach_err_${suffix}`
    const srvId = `srv_err_${suffix}`
    const chId = `ch_err_${suffix}`
    const bearer = `cmk_err_${suffix}`
    const token = `tok_err_${suffix}`

    await seedUserAndSession({ id: ownerId, name: "Owner", discriminator: "1011", sessionToken: token })
    await seedUserAndSession({
      id: botId,
      name: "ErrBot",
      discriminator: "4011",
      isBot: true,
      ownerUserId: ownerId,
    })
    const { doName } = await seedMachineAndCredential({
      machineId: machId,
      ownerUserId: ownerId,
      bearer,
      status: "offline",
    })
    await bindBotToMachine(botId, machId)
    await seedServerAndChannel({ serverId: srvId, channelId: chId, ownerId, memberIds: [ownerId, botId] })

    const viewer = await connectUserWs(ownerId, token)
    const machine = await connectMachineWs(bearer)
    try {
      await viewer.collector.waitFor((f) => f.type === WS_EVENTS.PRESENCE_SNAPSHOT)
      sendRuntimeWsJson(machine.ws, { type: "agent_activity", agentId: botId, state: "running" })
      await viewer.collector.waitFor(
        (f) => f.type === WS_EVENTS.STATUS_UPDATE && f.userId === botId && f.statusText !== null,
      )

      viewer.collector.frames.length = 0
      const stub = runtimeEnv.WS_DO.get(runtimeEnv.WS_DO.idFromName(`community-machine:${doName}`))
      await runInDurableObject(stub, async (instance, state) => {
        const ws = state.getWebSockets()[0]
        if (!ws) throw new Error("expected connected machine websocket")
        await (instance as unknown as {
          webSocketError(socket: WebSocket, err: unknown): Promise<void>
        }).webSocketError(ws, new Error("hibernation_transport_error"))
      })

      await viewer.collector.waitFor(
        (f) => f.type === WS_EVENTS.STATUS_UPDATE
          && f.userId === botId
          && f.statusEmoji === null
          && f.statusText === null,
      )
      await viewer.collector.waitFor(
        (f) => f.type === WS_EVENTS.PRESENCE_UPDATE && f.userId === botId && f.online === false,
      )
      const machRow = await runtimeEnv.DB.prepare(
        "SELECT status FROM community_machine WHERE id = ?",
      ).bind(machId).first<{ status: string }>()
      expect(machRow).toEqual({ status: "offline" })
      const profileRow = await runtimeEnv.DB.prepare(
        "SELECT status_emoji, status_text FROM community_user_profile WHERE user_id = ?",
      ).bind(botId).first<{ status_emoji: string | null; status_text: string | null }>()
      expect(profileRow).toEqual({ status_emoji: null, status_text: null })
    } finally {
      viewer.collector.close()
      machine.collector.close()
    }
  })

  it("hydrates persisted machine_pending_sync on workerd alarm and cleans up storage", async () => {
    const suffix = crypto.randomUUID().slice(0, 8)
    const ownerId = `owner_ps_${suffix}`
    const botId = `bot_ps_${suffix}`
    const machId = `mach_ps_${suffix}`
    const srvId = `srv_ps_${suffix}`
    const chId = `ch_ps_${suffix}`
    const bearer = `cmk_ps_${suffix}`
    const token = `tok_ps_${suffix}`

    await seedUserAndSession({ id: ownerId, name: "Owner", discriminator: "1012", sessionToken: token })
    await seedUserAndSession({
      id: botId,
      name: "PsBot",
      discriminator: "4012",
      isBot: true,
      ownerUserId: ownerId,
    })
    const { doName } = await seedMachineAndCredential({
      machineId: machId,
      ownerUserId: ownerId,
      bearer,
      status: "offline",
    })
    await bindBotToMachine(botId, machId)
    await seedServerAndChannel({ serverId: srvId, channelId: chId, ownerId, memberIds: [ownerId, botId] })

    const viewer = await connectUserWs(ownerId, token)
    const machine = await connectMachineWs(bearer)
    try {
      await viewer.collector.waitFor((f) => f.type === WS_EVENTS.PRESENCE_SNAPSHOT)
      viewer.collector.frames.length = 0

      // Seed machine_pending_sync as if an earlier isolate hibernated with pending online sync,
      // then invoke alarm() inside real workerd to verify hydration, online fanout, and key deletion.
      const stub = runtimeEnv.WS_DO.get(runtimeEnv.WS_DO.idFromName(`community-machine:${doName}`))
      const pendingKeyAfter = await runInDurableObject(stub, async (instance, state) => {
        await state.storage.put("machine_pending_sync", {
          onlinePresence: true,
          ownedBotRuntime: true,
        })
        const sync = (instance as unknown as {
          machineRuntimeSync: {
            pendingSyncHydrated: boolean
            pendingOnlinePresenceBroadcast: boolean
            pendingOwnedBotRuntimeSync: boolean
          }
        }).machineRuntimeSync
        sync.pendingSyncHydrated = false
        sync.pendingOnlinePresenceBroadcast = false
        sync.pendingOwnedBotRuntimeSync = false
        await (instance as unknown as { alarm(): Promise<void> }).alarm()
        return state.storage.get("machine_pending_sync")
      })

      expect(pendingKeyAfter).toBeUndefined()
      await viewer.collector.waitFor(
        (f) => f.type === WS_EVENTS.MACHINE_STATUS && f.machineId === machId && f.status === "online",
      )
      await viewer.collector.waitFor(
        (f) => f.type === WS_EVENTS.PRESENCE_UPDATE && f.userId === botId && f.online === true,
      )
    } finally {
      viewer.collector.close()
      machine.collector.close()
    }
  })
})
