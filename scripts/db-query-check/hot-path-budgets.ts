import type Sqlite from "better-sqlite3"
import type { DailyUsageSnapshot, ProviderQuotaSnapshot } from "../../src/shared/src/provider-telemetry"
import { createMigratedDb } from "../../src/shared/test/helpers/migrated-db"
import { recordBotModelObservation } from "../../src/shared/src/db/queries/community/bot"
import { listFollowingBotsForServer } from "../../src/shared/src/db/queries/community/bot-follow"
import {
  listVisibleChannelIdsForUser,
  listVisibleTopLevelChannelsForUser,
} from "../../src/shared/src/db/queries/community/channel"
import { findCredentialByHash } from "../../src/shared/src/db/queries/community/machine"
import { transitionMachineSessionEpoch } from "../../src/shared/src/db/queries/community/machine-session-epoch"
import {
  prepareMachineTimeZoneUpdate,
  prepareQuotaReplace,
  prepareUsageUpsert,
} from "../../src/ws-do/src/ws-durable/provider-telemetry-persistence"

export type HotPathPresetName = "ci" | "bench"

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
  }
}

const HOT_PATH_PRESETS: Record<HotPathPresetName, HotPathPreset> = {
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
    },
  },
}

export interface HotPathBudgetMetric {
  readonly id: string
  readonly iterations: number
  readonly sqlPerOp: number
  readonly changesPerOp: number
  readonly indexSummary: string
  readonly totalMs: number
  readonly avgMs: number
  readonly pass: boolean
  readonly failures: string[]
}

export interface HotPathBudgetReport {
  readonly preset: HotPathPresetName
  readonly totalChannels: number
  readonly seedMs: number
  readonly budgets: HotPathBudgetMetric[]
  readonly failures: string[]
}

interface CapturedSql {
  sql: string
  params: unknown[]
}

function d1Adapter(sqlite: Sqlite.Database, onRun?: (sql: string, params: unknown[], changes: number) => void): D1Database {
  return {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql)
      return {
        bind(...values: unknown[]) {
          return {
            run() {
              const info = statement.run(...values)
              onRun?.(sql, values, info.changes)
              return info
            },
          }
        },
      }
    },
  } as unknown as D1Database
}

function runD1Statement(statement: D1PreparedStatement): { changes: number } {
  return (statement as unknown as { run(): { changes: number } }).run()
}

function explainDetails(sqlite: Sqlite.Database, query: CapturedSql): string[] {
  const rows = sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params) as Array<{ detail: string }>
  return rows.map((row) => row.detail)
}

function makeQuotaSnapshot(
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

function makeUsageSnapshot(botId: string, day: string): DailyUsageSnapshot {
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

function seedFixture(sqlite: Sqlite.Database, preset: HotPathPreset): number {
  const startIso = "2026-12-01T00:00:00.000Z"
  const recentIso = new Date().toISOString()
  sqlite.transaction(() => {
    const insUser = sqlite.prepare(
      "INSERT INTO user (id, email, name, discriminator, isBot, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    insUser.run("owner_1", "owner@bench.local", "Owner", "0001", 0, startIso, startIso)
    insUser.run("bot_1", "bot1@bench.local", "BotOne", "1001", 1, startIso, startIso)
    insUser.run("bot_2", "bot2@bench.local", "BotTwo", "1002", 1, startIso, startIso)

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
  })()

  return preset.servers * preset.topChannelsPerServer + preset.dmChannels + preset.threads
}

export async function runHotPathBudgets(presetName: HotPathPresetName = "ci"): Promise<HotPathBudgetReport> {
  const preset = HOT_PATH_PRESETS[presetName]
  const captured: CapturedSql[] = []
  let capturing = false
  const { sqlite, db } = createMigratedDb({
    logQuery(sql, params) {
      if (capturing) captured.push({ sql, params })
    },
  })

  const recordMetric = (
    id: string,
    iterations: number,
    sqlPerOp: number,
    changesPerOp: number,
    indexSummary: string,
    totalMs: number,
    failures: string[],
  ): HotPathBudgetMetric => ({
    id,
    iterations,
    sqlPerOp,
    changesPerOp,
    indexSummary,
    totalMs: Number(totalMs.toFixed(2)),
    avgMs: Number((totalMs / Math.max(iterations, 1)).toFixed(4)),
    pass: failures.length === 0,
    failures,
  })

  try {
    const seedStart = performance.now()
    const totalChannels = seedFixture(sqlite, preset)
    const seedMs = Number((performance.now() - seedStart).toFixed(2))
    const budgets: HotPathBudgetMetric[] = []
    const epoch = { userId: "owner_1", machineId: "machine_1", credentialHash: "bench_cred_hash_01" }
    const identity = { machineId: "machine_1", userId: "owner_1" }

    // 1. hb steady-state online renew
    {
      const failures: string[] = []
      const machineIndexes = (sqlite.prepare("PRAGMA index_list(community_machine)").all() as Array<{ name: string }>).map(
        (row) => row.name,
      )
      if (machineIndexes.includes("idx_community_machine_user_last_seen")) {
        failures.push("dead index idx_community_machine_user_last_seen still exists on community_machine")
      }
      const beforeUpdatedAt = (
        sqlite.prepare("SELECT updated_at AS updatedAt FROM community_machine WHERE id = 'machine_1'").get() as {
          updatedAt: string
        }
      ).updatedAt

      captured.length = 0
      capturing = true
      const singleRes = await transitionMachineSessionEpoch(db, { type: "renew", epoch })
      capturing = false

      const sqlCount = captured.length
      const plan = captured[0] ? explainDetails(sqlite, captured[0]) : []
      const afterUpdatedAt = (
        sqlite.prepare("SELECT updated_at AS updatedAt FROM community_machine WHERE id = 'machine_1'").get() as {
          updatedAt: string
        }
      ).updatedAt
      if (singleRes.type !== "transitioned" || singleRes.priorStatus !== "online") {
        failures.push(`expected transitioned online renew, got ${singleRes.type}`)
      }
      if (sqlCount !== 1) failures.push(`expected 1 SQL for online renew, got ${sqlCount}`)
      if (afterUpdatedAt !== beforeUpdatedAt) failures.push("steady-state renew mutated updated_at")
      if (!plan.some((line) => line.includes("sqlite_autoindex_community_machine_1"))) {
        failures.push(`hb renew plan missed machine PK index: ${plan.join(" | ")}`)
      }

      const t0 = performance.now()
      for (let i = 0; i < preset.iterations.hb; i++) {
        await transitionMachineSessionEpoch(db, { type: "renew", epoch })
      }
      const elapsed = performance.now() - t0
      budgets.push(
        recordMetric("hb.online_renew", preset.iterations.hb, sqlCount, 1, "PK + credential_hash unique (0 sec-idx writes)", elapsed, failures),
      )
    }

    // 2. ready steady-state with unchanged metadata (skips funnel batch + updated_at)
    {
      const failures: string[] = []
      const metadata = {
        hostname: "bench-host",
        platform: "darwin",
        arch: "arm64",
        osRelease: "24.0",
        daemonVersion: "0.1.84",
        timeZone: "Asia/Shanghai",
        availableRuntimes: [],
      }
      const beforeUpdatedAt = (
        sqlite.prepare("SELECT updated_at AS updatedAt FROM community_machine WHERE id = 'machine_1'").get() as {
          updatedAt: string
        }
      ).updatedAt
      captured.length = 0
      capturing = true
      const singleRes = await transitionMachineSessionEpoch(db, { type: "ready", epoch, metadata })
      capturing = false

      const sqlCount = captured.length
      const touchedFunnel = captured.some((entry) => /community_funnel_analytics_event/i.test(entry.sql))
      const afterUpdatedAt = (
        sqlite.prepare("SELECT updated_at AS updatedAt FROM community_machine WHERE id = 'machine_1'").get() as {
          updatedAt: string
        }
      ).updatedAt
      if (singleRes.type !== "transitioned") failures.push(`expected transitioned ready, got ${singleRes.type}`)
      if (sqlCount !== 2) failures.push(`expected 2 SQLs for steady-state ready, got ${sqlCount}`)
      if (touchedFunnel) failures.push("steady-state ready executed community_funnel_analytics_event insert")
      if (afterUpdatedAt !== beforeUpdatedAt) failures.push("steady-state ready mutated updated_at")

      const t0 = performance.now()
      for (let i = 0; i < preset.iterations.ready; i++) {
        await transitionMachineSessionEpoch(db, { type: "ready", epoch, metadata })
      }
      const elapsed = performance.now() - t0
      budgets.push(
        recordMetric("ready.steady_state", preset.iterations.ready, sqlCount, 1, "PK last_seen_at only (0 funnel writes)", elapsed, failures),
      )
    }

    // 3 & 4. quota 30d same-day O(1) json_replace & same-epoch error 0-write no-op
    {
      const d1 = d1Adapter(sqlite)
      const sourceEpoch = "A".repeat(22)
      for (let d = 0; d < 30; d++) {
        const dt = new Date("2026-11-08T00:00:00.000Z")
        dt.setUTCDate(dt.getUTCDate() + d)
        const day = dt.toISOString().slice(0, 10)
        runD1Statement(prepareQuotaReplace(d1, identity, makeQuotaSnapshot(sourceEpoch, d + 1), `${day}T12:00:00.000Z`, day))
      }

      const failuresSameDay: string[] = []
      const t0 = performance.now()
      let totalChanges = 0
      for (let i = 0; i < preset.iterations.quotaSameDay; i++) {
        const pct = (i % 90) + 1
        totalChanges += runD1Statement(
          prepareQuotaReplace(d1, identity, makeQuotaSnapshot(sourceEpoch, pct), "2026-12-07T12:00:00.000Z", "2026-12-07"),
        ).changes
      }
      const elapsedSameDay = performance.now() - t0
      const storedAfter = sqlite
        .prepare("SELECT daily_history AS dh FROM community_machine_backend_quota WHERE machine_id='machine_1' AND agent_backend_id='claude'")
        .get() as { dh: string }
      const history = JSON.parse(storedAfter.dh) as Array<{ day: string; limits: Array<{ usedPercent: number }> }>
      const expectedLastPct = ((preset.iterations.quotaSameDay - 1) % 90) + 1
      if (history.length !== 30) failuresSameDay.push(`expected 30 daily_history entries, got ${history.length}`)
      if (history[0]?.day !== "2026-11-08") failuresSameDay.push(`expected first day 2026-11-08, got ${history[0]?.day}`)
      if (history[29]?.day !== "2026-12-07") failuresSameDay.push(`expected last day 2026-12-07, got ${history[29]?.day}`)
      if (history[29]?.limits?.[0]?.usedPercent !== expectedLastPct) {
        failuresSameDay.push(`expected last usedPercent=${expectedLastPct}, got ${history[29]?.limits?.[0]?.usedPercent}`)
      }
      if (totalChanges !== preset.iterations.quotaSameDay) {
        failuresSameDay.push(`expected ${preset.iterations.quotaSameDay} changes, got ${totalChanges}`)
      }
      budgets.push(
        recordMetric(
          "quota.same_day_30d",
          preset.iterations.quotaSameDay,
          1,
          totalChanges / preset.iterations.quotaSameDay,
          "O(1) json_replace($[#-1])",
          elapsedSameDay,
          failuresSameDay,
        ),
      )

      const failuresErr: string[] = []
      const t1 = performance.now()
      let errChanges = 0
      for (let i = 0; i < preset.iterations.quotaError; i++) {
        errChanges += runD1Statement(
          prepareQuotaReplace(d1, identity, makeQuotaSnapshot(sourceEpoch, 0, "error"), "2026-12-07T12:05:00.000Z", "2026-12-07"),
        ).changes
      }
      const elapsedErr = performance.now() - t1
      if (errChanges !== 0) failuresErr.push(`expected 0 changes for same-epoch error no-op, got ${errChanges}`)
      budgets.push(
        recordMetric(
          "quota.same_epoch_error_noop",
          preset.iterations.quotaError,
          1,
          errChanges / preset.iterations.quotaError,
          "ON CONFLICT WHERE skip (0 writes)",
          elapsedErr,
          failuresErr,
        ),
      )
    }

    // 5. usage unchanged no-op
    {
      const d1 = d1Adapter(sqlite)
      const snap = makeUsageSnapshot("bot_1", "2026-12-07")
      runD1Statement(prepareUsageUpsert(d1, "machine_1", snap, "2026-12-07T10:00:00.000Z"))
      const failures: string[] = []
      let noopChanges = 0
      const t0 = performance.now()
      for (let i = 0; i < preset.iterations.usageNoop; i++) {
        noopChanges += runD1Statement(prepareUsageUpsert(d1, "machine_1", snap, "2026-12-07T10:01:00.000Z")).changes
      }
      const elapsed = performance.now() - t0
      if (noopChanges !== 0) failures.push(`expected 0 changes for unchanged usage upsert, got ${noopChanges}`)
      budgets.push(
        recordMetric(
          "usage.unchanged_noop",
          preset.iterations.usageNoop,
          1,
          noopChanges / preset.iterations.usageNoop,
          "ON CONFLICT WHERE skip (0 writes)",
          elapsed,
          failures,
        ),
      )
    }

    // 6. machine.time_zone unchanged no-op
    {
      const d1 = d1Adapter(sqlite)
      const failures: string[] = []
      let tzChanges = 0
      const t0 = performance.now()
      for (let i = 0; i < preset.iterations.timeZoneNoop; i++) {
        tzChanges += runD1Statement(prepareMachineTimeZoneUpdate(d1, identity, "Asia/Shanghai")).changes
      }
      const elapsed = performance.now() - t0
      if (tzChanges !== 0) failures.push(`expected 0 changes for unchanged time_zone update, got ${tzChanges}`)
      budgets.push(
        recordMetric(
          "machine.time_zone_noop",
          preset.iterations.timeZoneNoop,
          1,
          tzChanges / preset.iterations.timeZoneNoop,
          "WHERE time_zone != ? skip (0 writes)",
          elapsed,
          failures,
        ),
      )
    }

    // 7. model_observation unchanged/older no-op
    {
      const report = {
        agentId: "bot_1",
        backendId: "claude",
        model: "claude-sonnet-4-6",
        runtimeConfigRevision: 1,
        observedAt: "2026-12-07T10:00:00.000Z",
      }
      await recordBotModelObservation(db, "owner_1", "machine_1", report)
      const failures: string[] = []
      captured.length = 0
      capturing = true
      await recordBotModelObservation(db, "owner_1", "machine_1", report)
      capturing = false
      const sqlCount = captured.length
      if (sqlCount !== 1) failures.push(`expected 1 SQL for repeated model_observation, got ${sqlCount}`)

      const beforeChanges = sqlite.prepare("SELECT total_changes() AS total").get() as { total: number }
      const t0 = performance.now()
      for (let i = 0; i < preset.iterations.modelNoop; i++) {
        await recordBotModelObservation(db, "owner_1", "machine_1", report)
      }
      const elapsed = performance.now() - t0
      const afterChanges = sqlite.prepare("SELECT total_changes() AS total").get() as { total: number }
      const deltaChanges = afterChanges.total - beforeChanges.total
      if (deltaChanges !== 0) failures.push(`expected 0 DB writes for repeated model_observation, got ${deltaChanges}`)
      budgets.push(
        recordMetric(
          "bot.model_observation_noop",
          preset.iterations.modelNoop,
          sqlCount,
          deltaChanges / preset.iterations.modelNoop,
          "observedAt guard (0 writes)",
          elapsed,
          failures,
        ),
      )
    }

    // 8. credential last_used_at 5-minute throttle
    {
      const failures: string[] = []
      captured.length = 0
      capturing = true
      const single = await findCredentialByHash(db, "bench_cred_hash_01")
      capturing = false
      const sqlCount = captured.length
      if (!single || single.machineId !== "machine_1") failures.push("credential lookup did not return machine_1")
      if (sqlCount !== 1) failures.push(`expected 1 SQL (SELECT only) within 5m throttle, got ${sqlCount}`)

      const beforeChanges = sqlite.prepare("SELECT total_changes() AS total").get() as { total: number }
      const t0 = performance.now()
      for (let i = 0; i < preset.iterations.credentialThrottle; i++) {
        await findCredentialByHash(db, "bench_cred_hash_01")
      }
      const elapsed = performance.now() - t0
      const afterChanges = sqlite.prepare("SELECT total_changes() AS total").get() as { total: number }
      const deltaChanges = afterChanges.total - beforeChanges.total
      if (deltaChanges !== 0) failures.push(`expected 0 writes within 5m throttle, got ${deltaChanges}`)
      budgets.push(
        recordMetric(
          "credential.last_used_throttle",
          preset.iterations.credentialThrottle,
          sqlCount,
          deltaChanges / preset.iterations.credentialThrottle,
          "SELECT only within 5m (0 writes)",
          elapsed,
          failures,
        ),
      )
    }

    // 9. 6A multi-server visible channels (top-level partial index + all-channels index)
    {
      const failures: string[] = []
      const serverIds = ["srv_0", "srv_1", "srv_2", "srv_3", "srv_4"]
      captured.length = 0
      capturing = true
      const topRows = await listVisibleTopLevelChannelsForUser(db, "owner_1", { serverIds })
      capturing = false

      const topSqlCount = captured.length
      const channelQuery = captured.find((entry) => /community_channel/i.test(entry.sql) && /json_each/i.test(entry.sql))
      const topPlan = channelQuery ? explainDetails(sqlite, channelQuery) : []
      const expectedTopCount = serverIds.length * preset.topChannelsPerServer
      if (topSqlCount > 2) {
        failures.push(`expected <= 2 SQLs for 6A top-level channels, got ${topSqlCount}`)
      }
      if (topRows.length !== expectedTopCount) {
        failures.push(`expected ${expectedTopCount} visible top-level channels, got ${topRows.length}`)
      }
      if (!topPlan.some((line) => line.includes("idx_channel_server_top_position"))) {
        failures.push(`6A top-level query missed idx_channel_server_top_position: ${topPlan.join(" | ")}`)
      }
      if (topPlan.some((line) => line.includes("idx_channel_parent") || /SCAN\s+community_channel\b/i.test(line))) {
        failures.push(`6A degraded to idx_channel_parent or full scan: ${topPlan.join(" | ")}`)
      }

      captured.length = 0
      capturing = true
      const allIds = await listVisibleChannelIdsForUser(db, "owner_1")
      capturing = false
      const allChannelQuery = captured.find((entry) => /community_channel/i.test(entry.sql) && /json_each/i.test(entry.sql))
      const allPlan = allChannelQuery ? explainDetails(sqlite, allChannelQuery) : []
      if (!allPlan.some((line) => line.includes("idx_channel_server_position"))) {
        failures.push(`6A all-channels query missed idx_channel_server_position: ${allPlan.join(" | ")}`)
      }
      if (allIds.length < expectedTopCount) {
        failures.push(`expected >= ${expectedTopCount} total visible channels/threads, got ${allIds.length}`)
      }

      const t0 = performance.now()
      for (let i = 0; i < preset.iterations.visibleChannels; i++) {
        await listVisibleTopLevelChannelsForUser(db, "owner_1", { serverIds })
      }
      const elapsed = performance.now() - t0
      budgets.push(
        recordMetric(
          "channel.visible_top_level_6a",
          preset.iterations.visibleChannels,
          topSqlCount,
          0,
          "json_each -> idx_channel_server_top_position",
          elapsed,
          failures,
        ),
      )
    }

    // 10. 6B listFollowingBotsForServer driving from idx_bot_channel_follow_server
    {
      const failures: string[] = []
      captured.length = 0
      capturing = true
      const followed = await listFollowingBotsForServer(db, "srv_0", "owner_1")
      capturing = false

      const followQuery = captured.find((entry) => /community_bot_channel_follow/i.test(entry.sql))
      const followPlan = followQuery ? explainDetails(sqlite, followQuery) : []
      if (followed.length !== 5) failures.push(`expected 5 followed bots on srv_0, got ${followed.length}`)
      if (!followPlan[0]?.includes("idx_bot_channel_follow_server")) {
        failures.push(`6B did not drive from idx_bot_channel_follow_server: ${followPlan.join(" | ")}`)
      }

      const t0 = performance.now()
      for (let i = 0; i < preset.iterations.followingBots; i++) {
        await listFollowingBotsForServer(db, "srv_0", "owner_1")
      }
      const elapsed = performance.now() - t0
      budgets.push(
        recordMetric(
          "bot_follow.server_6b",
          preset.iterations.followingBots,
          captured.length,
          0,
          "idx_bot_channel_follow_server -> channel PK",
          elapsed,
          failures,
        ),
      )
    }

    const failures = budgets.flatMap((entry) => entry.failures.map((msg) => `[${entry.id}] ${msg}`))
    return { preset: presetName, totalChannels, seedMs, budgets, failures }
  } finally {
    sqlite.close()
  }
}

export function assertHotPathBudgets(report: HotPathBudgetReport): void {
  if (report.failures.length > 0) {
    throw new Error(`DB hot-path budget check failed:\n- ${report.failures.join("\n- ")}`)
  }
}

export function formatHotPathBudgetTable(report: HotPathBudgetReport): string {
  const lines = [
    `DB Hot-Path Budgets & Benchmark (preset=${report.preset}, channels=${report.totalChannels.toLocaleString()}, seed=${report.seedMs}ms)`,
    "",
    "| Budget | Iters | SQL/op | Writes/op | Index / Fast Path | Total (ms) | Avg (ms) | Status |",
    "|---|---:|---:|---:|---|---:|---:|---|",
  ]
  for (const row of report.budgets) {
    lines.push(
      `| ${row.id} | ${row.iterations} | ${row.sqlPerOp} | ${row.changesPerOp} | ${row.indexSummary} | ${row.totalMs.toFixed(2)} | ${row.avgMs.toFixed(4)} | ${row.pass ? "PASS" : "FAIL"} |`,
    )
  }
  return lines.join("\n")
}
