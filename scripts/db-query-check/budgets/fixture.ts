import type Sqlite from "better-sqlite3"
import type { DailyUsageSnapshot, ProviderQuotaSnapshot } from "../../../src/shared/src/models/provider-telemetry"
import type { HotPathPresetName } from "./runner"

interface HotPathPreset {
  readonly name: HotPathPresetName
  readonly servers: number
  readonly topChannelsPerServer: number
  readonly dmChannels: number
  readonly threads: number
  readonly srv0Threads: number
  readonly iterations: {
    readonly hb: number
    readonly ready: number
    readonly quotaSameDay: number
    readonly quotaError: number
    readonly usageNoop: number
    readonly timeZoneNoop: number
    readonly modelNoop: number
    readonly credentialThrottle: number
    readonly visibleChannels: number
    readonly followingBots: number
    readonly notifyThreads: number
    readonly inboxPullPipeline: number
    readonly attachmentBatch: number
    readonly sidebarThreads: number
    readonly attentionProjection: number
    readonly resyncWakesPrefilter: number
    readonly workThreadListAndArchive: number
    readonly botTaskDoneParticipants: number
    readonly messageReadPagination: number
    readonly messageSendAndCursor: number
  }
}

export const HOT_PATH_PRESETS: Record<HotPathPresetName, HotPathPreset> = {
  ci: {
    name: "ci",
    servers: 40,
    topChannelsPerServer: 10,
    dmChannels: 400,
    threads: 1_600,
    srv0Threads: 400,
    iterations: {
      hb: 40,
      ready: 20,
      quotaSameDay: 40,
      quotaError: 40,
      usageNoop: 40,
      timeZoneNoop: 40,
      modelNoop: 40,
      credentialThrottle: 40,
      visibleChannels: 20,
      followingBots: 40,
      notifyThreads: 40,
      inboxPullPipeline: 20,
      attachmentBatch: 40,
      sidebarThreads: 20,
      attentionProjection: 10,
      resyncWakesPrefilter: 20,
      workThreadListAndArchive: 20,
      botTaskDoneParticipants: 20,
      messageReadPagination: 40,
      messageSendAndCursor: 20,
    },
  },
  bench: {
    name: "bench",
    servers: 200,
    topChannelsPerServer: 20,
    dmChannels: 6_000,
    threads: 40_000,
    srv0Threads: 2_000,
    iterations: {
      hb: 2_000,
      ready: 500,
      quotaSameDay: 2_000,
      quotaError: 2_000,
      usageNoop: 2_000,
      timeZoneNoop: 2_000,
      modelNoop: 1_000,
      credentialThrottle: 1_000,
      visibleChannels: 200,
      followingBots: 500,
      notifyThreads: 1_000,
      inboxPullPipeline: 200,
      attachmentBatch: 1_000,
      sidebarThreads: 200,
      attentionProjection: 100,
      resyncWakesPrefilter: 200,
      workThreadListAndArchive: 200,
      botTaskDoneParticipants: 200,
      messageReadPagination: 500,
      messageSendAndCursor: 200,
    },
  },
}

export function makeQuotaSnapshot(
  sourceEpoch: string,
  usedPercent: number,
  status: "available" | "error" = "available",
): ProviderQuotaSnapshot {
  if (status === "error") {
    return {
      agentBackendId: "claude",
      observation: {
        status: "error",
        sourceEpoch,
        code: "network",
        retryable: true,
      },
    }
  }
  return {
    agentBackendId: "claude",
    observation: {
      status: "available",
      sourceEpoch,
      planName: "Max",
      freshForSeconds: 300,
      limits: [
        {
          bucket: {
            limitId: "primary",
            product: { kind: "reported", id: "claude", displayName: "Claude" },
            model: { kind: "not_applicable" },
            window: { kind: "rolling", durationSeconds: 18_000, displayName: "5 hours" },
          },
          usedPercent,
        },
      ],
    },
  }
}

export function makeUsageSnapshot(botId: string, day: string): DailyUsageSnapshot {
  return {
    botId,
    day,
    metrics: { input: 1_200, output: 450, cache: 3_600, activeMs: 90_000 },
    breakdowns: [
      {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        input: 1_200,
        output: 450,
        cache: 3_600,
        activeMs: 90_000,
      },
    ],
  }
}

export function seedFixture(sqlite: Sqlite.Database, preset: HotPathPreset): number {
  const startIso = "2026-12-01T00:00:00.000Z"
  const recentIso = new Date().toISOString()
  sqlite.transaction(() => {
    const insUser = sqlite.prepare(
      "INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    insUser.run("owner_1", "owner@bench.local", "Owner", "0001", 0, null, startIso, startIso)
    insUser.run("bot_1", "bot1@bench.local", "BotOne", "1001", 1, "owner_1", startIso, startIso)
    insUser.run("bot_2", "bot2@bench.local", "BotTwo", "1002", 1, "owner_1", startIso, startIso)

    sqlite.prepare(
      "INSERT INTO product_plan (id, display_name, is_default, is_active, created_at, updated_at) VALUES ('free_bench', 'Free Bench', 1, 1, ?, ?) ON CONFLICT DO NOTHING",
    ).run(startIso, startIso)
    sqlite.prepare(
      "INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, os_release, daemon_version, time_zone, available_runtimes, status, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "machine_1",
      "owner_1",
      "bench-host",
      "bench-host",
      "darwin",
      "arm64",
      "24.0",
      "0.1.84",
      "Asia/Shanghai",
      "[]",
      "online",
      "2026-12-07T00:00:00.000Z",
      startIso,
      "2026-12-07T00:00:00.000Z",
    )
    sqlite.prepare(
      "INSERT INTO community_machine_credential (id, user_id, machine_id, credential_hash, do_name, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("cred_1", "owner_1", "machine_1", "bench_cred_hash_01", "bench_do_1", startIso, recentIso)

    const insBinding = sqlite.prepare(
      "INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at) VALUES (?, ?, ?, 1, ?)",
    )
    insBinding.run("bot_1", "machine_1", "claude", startIso)
    insBinding.run("bot_2", "machine_1", "claude", startIso)

    const insSrv = sqlite.prepare(
      "INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES (?, ?, ?, 'owner_1', ?)",
    )
    const insMem = sqlite.prepare(
      "INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, ?, ?, 'member', ?)",
    )
    const insCh = sqlite.prepare(
      "INSERT INTO community_channel (id, server_id, name, type, position, parent_channel_id, archived, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)",
    )

    for (let s = 0; s < preset.servers; s++) {
      const sid = `srv_${s}`
      insSrv.run(sid, `Server ${s}`, String(1000 + s).slice(-4), startIso)
      if (s < 5) {
        insMem.run(`sm_owner_${s}`, sid, "owner_1", startIso)
        insMem.run(`sm_bot1_${s}`, sid, "bot_1", startIso)
        insMem.run(`sm_bot2_${s}`, sid, "bot_2", startIso)
      }
      for (let c = 0; c < preset.topChannelsPerServer; c++) {
        insCh.run(`ch_${s}_${c}`, sid, `chan-${c}`, "text", c, null, startIso)
      }
    }
    for (let d = 0; d < preset.dmChannels; d++) {
      insCh.run(`dm_${d}`, null, null, "dm", 0, null, startIso)
    }
    for (let t = 0; t < preset.threads; t++) {
      const onSrv0 = t < preset.srv0Threads
      const serverIndex = onSrv0 ? 0 : (t % (preset.servers - 1)) + 1
      insCh.run(
        `th_${t}`,
        `srv_${serverIndex}`,
        `thread-${t}`,
        "thread",
        0,
        `ch_${serverIndex}_0`,
        startIso,
      )
    }

    const insFollow = sqlite.prepare(
      "INSERT INTO community_bot_channel_follow (bot_id, channel_id, server_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    )
    for (let f = 0; f < 5; f++) {
      insFollow.run("bot_1", `ch_0_${f}`, "srv_0", startIso, startIso)
    }
    for (let f = 1; f <= Math.min(15, preset.servers - 1); f++) {
      insFollow.run("bot_2", `ch_${f}_0`, `srv_${f}`, startIso, startIso)
    }

    const insMsg = sqlite.prepare(
      "INSERT INTO community_message (id, author_id, content, channel_id, seq, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    const updSeq = sqlite.prepare(
      "UPDATE community_channel SET last_seq = ?, last_visible_seq = ? WHERE id = ?",
    )
    const insCursor = sqlite.prepare(
      "INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev) VALUES (?, ?, ?, 0, ?, ?, ?, ?, 0)",
    )
    const insNotify = sqlite.prepare(
      "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES (?, ?, ?, 'notify', 'spoke', ?)",
    )
    const unreadStart = Math.max(0, preset.srv0Threads - 2)
    insMsg.run("msg_parent_0", "owner_1", "parent opener 0", "ch_0_0", 1, startIso)
    insMsg.run("msg_parent_1", "owner_1", "parent opener 1", "ch_0_0", 2, startIso)
    updSeq.run(2, 2, "ch_0_0")
    insCursor.run("bot_1", "ch_0_0", 0, 2, "msg_parent_1", startIso, 0)
    sqlite.prepare("UPDATE community_channel SET parent_message_id = 'msg_parent_0' WHERE id = ?").run(`th_${unreadStart}`)
    sqlite.prepare("UPDATE community_channel SET parent_message_id = 'msg_parent_1' WHERE id = ?").run(`th_${unreadStart + 1}`)
    const unreadTime = "2026-12-07T01:00:00.000Z"
    for (let t = 0; t < preset.srv0Threads; t++) {
      const tid = `th_${t}`
      const isUnread = t >= unreadStart
      const seq = isUnread ? 2 : 1
      updSeq.run(seq, seq, tid)
      insCursor.run("bot_1", tid, 1, 1, `msg_${t}_1`, startIso, isUnread ? 1 : 0)
      insNotify.run(`cm_notify_bot1_${t}`, tid, "bot_1", startIso)
      if (isUnread) {
        insMsg.run(`msg_${t}_2`, "owner_1", `unread thread msg ${t}`, tid, 2, unreadTime)
      }
    }
  })()

  return preset.servers * preset.topChannelsPerServer + preset.dmChannels + preset.threads
}
