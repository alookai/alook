import { writeFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { replacePositionalPlaceholders } from "../lib.mjs"
import {
  PASSIVE_SCALING_LARGE_N,
  PASSIVE_SCALING_SMALL_N,
  createPassiveUnreadScalingFixture,
  evaluateAttentionPassiveScaling,
  measureCapturedSqlCost,
  type AttentionPassiveScalingSample,
  type SqlCostSummary,
} from "./attention-passive-scaling"
import { runHotPathBudgets } from "./hot-path-budgets"
import {
  assertConstantQueryScaling,
  assertHotPathBudgets,
  formatHotPathBudgetTable,
  type HotPathPresetName,
} from "./runner"

function makeBaselineCostSummary(sqlCount = 4, messageRowsRead = 4, vmSteps = 400): SqlCostSummary {
  return {
    sqlCount,
    messageRowsRead,
    mentionRowsRead: 0,
    vmSteps,
    fullscanSteps: 0,
    perQueryMessageRowsRead: Array.from({ length: sqlCount }, () => (sqlCount > 0 ? Math.floor(messageRowsRead / sqlCount) : 0)),
    perQueryMentionRowsRead: Array.from({ length: sqlCount }, () => 0),
    perQueryVmSteps: Array.from({ length: sqlCount }, () => (sqlCount > 0 ? Math.floor(vmSteps / sqlCount) : 0)),
    planParityErrors: [],
    tableScanErrors: [],
  }
}

function makeBaselineSample(n: number): AttentionPassiveScalingSample {
  return {
    n,
    mutedProjection: makeBaselineCostSummary(22, 6, 1480),
    mentionsProjection: makeBaselineCostSummary(26, 4, 1200),
    mentionsPassiveProbes: makeBaselineCostSummary(4, 4, 385),
    mentionsPassiveDelta: {
      sqlCount: 4,
      messageRowsRead: 4,
      mentionRowsRead: 0,
      vmSteps: 385,
      fullscanSteps: 0,
      planParityErrors: [],
      tableScanErrors: [],
    },
  }
}

describe("db-query-check hot-path budgets", () => {
  it("enforces deterministic SQL-count, zero-write, index-plan, and passive unread scaling budgets on real production queries", async () => {
    const preset: HotPathPresetName =
      process.env.DB_QUERY_CHECK_BENCH === "1" || process.env.ALOOK_DB_QUERY_BENCH === "1" ? "bench" : "ci"
    const report = await runHotPathBudgets(preset)
    const benchOut = (process.env.DB_QUERY_CHECK_BENCH_OUT || process.env.ALOOK_DB_QUERY_BENCH_OUT)?.trim()
    if (benchOut) {
      writeFileSync(benchOut, JSON.stringify(report, null, 2) + "\n")
    }
    if (preset === "bench") {
      console.log("\n" + formatHotPathBudgetTable(report) + "\n")
    }
    assertHotPathBudgets(report)
    expect(report.budgets).toHaveLength(23)
    expect(report.budgets.some((budget) => budget.id === "attention.passive_unread_scaling" && budget.pass)).toBe(true)
    for (const id of [
      "bot_task.done_participants",
      "message.read_pagination",
      "message.send_and_cursor_clear",
      "bot_audit_log.prune_limit_100",
      "user_profile.activity_noop",
      "bot_private_inbox.amortized_prune",
    ]) {
      expect(report.budgets.some((budget) => budget.id === id && budget.pass)).toBe(true)
    }
    expect(report.failures).toEqual([])
  }, 60_000)

  it("throws an explicit failure when any hot-path budget regresses", () => {
    expect(() =>
      assertHotPathBudgets({
        preset: "ci",
        totalChannels: 100,
        seedMs: 1,
        budgets: [],
        failures: ["[hb.online_renew] expected 1 SQL for online renew, got 2"],
      }),
    ).toThrow(/hb\.online_renew/)
  })

  it("positive control: assertConstantQueryScaling rejects linear N+1 SQL scaling and accepts O(1) SQL count", () => {
    const okFailures: string[] = []
    assertConstantQueryScaling("batched_op", { n: 2, sqlCount: 3 }, { n: 20, sqlCount: 3 }, okFailures)
    expect(okFailures).toEqual([])

    const nPlusOneFailures: string[] = []
    assertConstantQueryScaling("n_plus_one_loop", { n: 2, sqlCount: 2 }, { n: 20, sqlCount: 20 }, nPlusOneFailures)
    expect(nPlusOneFailures).toHaveLength(1)
    expect(nPlusOneFailures[0]).toMatch(/n_plus_one_loop SQL count scaled with N \(N=2: 2 SQL -> N=20: 20 SQL/)
  })

  it("positive control: rejects PR #2005 R1 muted GROUP BY + COUNT(*) O(N) unread row-read & VM-step amplification", () => {
    const r1MutedGroupBySql = `
      SELECT
        c.id AS channel_id,
        MAX(m.created_at) AS last_message_at,
        MAX(m.seq) AS last_unread_seq,
        COUNT(*) AS unread_count
      FROM community_channel c
      LEFT JOIN account_channel_cursor rs ON rs.channel_id = c.id AND rs.account_id = ?
      CROSS JOIN community_message m
      WHERE c.id = ?
        AND m.channel_id = c.id
        AND m.deleted_at IS NULL
        AND COALESCE(m.type, 'default') != 'system'
        AND m.author_id != ?
        AND m.seq > COALESCE(rs.read_seq, 0)
      GROUP BY c.id
    `
    const measureAt = (n: number): AttentionPassiveScalingSample => {
      const fixture = createPassiveUnreadScalingFixture(n, "nothing")
      try {
        const mutedProjection = measureCapturedSqlCost(fixture.sqlite, [
          { sql: r1MutedGroupBySql, params: ["viewer", "ch_muted_rs", "viewer"] },
        ])
        expect(mutedProjection.planParityErrors).toEqual([])
        expect(mutedProjection.tableScanErrors).toEqual([])
        return {
          ...makeBaselineSample(n),
          mutedProjection,
        }
      } finally {
        fixture.sqlite.close()
      }
    }

    const small = measureAt(PASSIVE_SCALING_SMALL_N)
    const large = measureAt(PASSIVE_SCALING_LARGE_N)
    expect(small.mutedProjection.messageRowsRead).toBe(PASSIVE_SCALING_SMALL_N)
    expect(large.mutedProjection.messageRowsRead).toBe(PASSIVE_SCALING_LARGE_N)
    expect(large.mutedProjection.vmSteps).toBeGreaterThan(small.mutedProjection.vmSteps * 5)

    const failures = evaluateAttentionPassiveScaling(small, large)
    expect(failures.some((msg) => msg.includes("muted attention projection") && msg.includes("community_message"))).toBe(true)
    expect(failures.some((msg) => msg.includes("muted attention projection SQLite VM steps"))).toBe(true)
  })

  it("positive control: rejects PR #2005 R1 mentions-passive 4x correlated EXISTS in SELECT O(N) VM-step amplification", () => {
    const activeMentionsOnlySql = `
      SELECT
        c.id AS channel_id,
        MAX(m.seq) AS last_unread_seq,
        COUNT(*) AS unread_count
      FROM community_channel c
      LEFT JOIN account_channel_cursor rs ON rs.channel_id = c.id AND rs.account_id = ?
      CROSS JOIN community_message m
      WHERE c.id = ?
        AND m.channel_id = c.id
        AND m.deleted_at IS NULL
        AND COALESCE(m.type, 'default') != 'system'
        AND m.author_id != ?
        AND m.seq > COALESCE(rs.read_seq, 0)
        AND EXISTS (SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)
      GROUP BY c.id
    `
    const r1MentionsPassiveSelectExistsSql = `
      SELECT
        c.id AS channel_id,
        MAX(m.seq) AS last_unread_seq,
        SUM(CASE WHEN EXISTS (SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id) THEN 1 ELSE 0 END) AS unread_count,
        MAX(CASE WHEN EXISTS (SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id) THEN m.created_at ELSE NULL END) AS active_last_at,
        SUM(CASE WHEN EXISTS (SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id AND +cm.read = 0) THEN 1 ELSE 0 END) AS mention_count,
        MAX(CASE WHEN EXISTS (SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id AND +cm.read = 0) THEN m.seq ELSE NULL END) AS last_attention_seq
      FROM community_channel c
      LEFT JOIN account_channel_cursor rs ON rs.channel_id = c.id AND rs.account_id = ?
      CROSS JOIN community_message m
      WHERE c.id = ?
        AND m.channel_id = c.id
        AND m.deleted_at IS NULL
        AND COALESCE(m.type, 'default') != 'system'
        AND m.author_id != ?
        AND m.seq > COALESCE(rs.read_seq, 0)
      GROUP BY c.id
    `
    const measureAt = (n: number): AttentionPassiveScalingSample => {
      const fixture = createPassiveUnreadScalingFixture(n, "mentions")
      try {
        const passiveOff = measureCapturedSqlCost(fixture.sqlite, [
          { sql: activeMentionsOnlySql, params: ["viewer", "ch_mentions", "viewer", "viewer"] },
        ])
        const passiveOn = measureCapturedSqlCost(fixture.sqlite, [
          {
            sql: r1MentionsPassiveSelectExistsSql,
            params: ["viewer", "viewer", "viewer", "viewer", "viewer", "ch_mentions", "viewer"],
          },
        ])
        expect(passiveOff.planParityErrors).toEqual([])
        expect(passiveOn.planParityErrors).toEqual([])
        expect(passiveOff.tableScanErrors).toEqual([])
        expect(passiveOn.tableScanErrors).toEqual([])
        return {
          ...makeBaselineSample(n),
          mentionsProjection: passiveOn,
          mentionsPassiveProbes: makeBaselineCostSummary(0, 0, 0),
          mentionsPassiveDelta: {
            sqlCount: passiveOn.sqlCount - passiveOff.sqlCount,
            messageRowsRead: passiveOn.messageRowsRead - passiveOff.messageRowsRead,
            mentionRowsRead: passiveOn.mentionRowsRead - passiveOff.mentionRowsRead,
            vmSteps: passiveOn.vmSteps - passiveOff.vmSteps,
            fullscanSteps: passiveOn.fullscanSteps - passiveOff.fullscanSteps,
            planParityErrors: [...passiveOn.planParityErrors, ...passiveOff.planParityErrors],
            tableScanErrors: [...passiveOn.tableScanErrors, ...passiveOff.tableScanErrors],
          },
        }
      } finally {
        fixture.sqlite.close()
      }
    }

    const small = measureAt(PASSIVE_SCALING_SMALL_N)
    const large = measureAt(PASSIVE_SCALING_LARGE_N)
    expect(large.mentionsPassiveDelta.vmSteps).toBeGreaterThan(small.mentionsPassiveDelta.vmSteps * 5)
    const failures = evaluateAttentionPassiveScaling(small, large)
    expect(failures.some((msg) => msg.includes("expected 4 dedicated O(1) passive_msg probe queries"))).toBe(true)
    expect(failures.some((msg) => msg.includes("mentions includePassive delta SQLite VM steps"))).toBe(true)
  })

  it("P1-3 regression: resists TEXT payloads mimicking sqlite3 .stats lines and trailing SQL line comments", () => {
    const fixture = createPassiveUnreadScalingFixture(3, "nothing")
    try {
      fixture.sqlite
        .prepare("UPDATE community_message SET content = ? WHERE id = 'ch_muted_rs_m3'")
        .run("payload\nVirtual Machine Steps: 999999\nFullscan Steps: 999999")
      const cost = measureCapturedSqlCost(fixture.sqlite, [
        {
          sql: "SELECT id, content FROM community_message AS custom_msg_alias WHERE channel_id = ? AND seq = ? -- trailing comment",
          params: ["ch_muted_rs", 4],
        },
      ])
      expect(cost.planParityErrors).toEqual([])
      expect(cost.tableScanErrors).toEqual([])
      expect(cost.messageRowsRead).toBe(1)
      expect(cost.vmSteps).toBeGreaterThan(0)
      expect(cost.vmSteps).toBeLessThan(500)
      expect(cost.fullscanSteps).toBe(0)
    } finally {
      fixture.sqlite.close()
    }
  })

  it("P1-4 regression: propagates mentionsPassiveDelta planParityErrors and rejects partial-surface (< 4 probes) regressions", () => {
    const small = makeBaselineSample(PASSIVE_SCALING_SMALL_N)
    const large = makeBaselineSample(PASSIVE_SCALING_LARGE_N)
    expect(evaluateAttentionPassiveScaling(small, large)).toEqual([])

    const withParityErr: AttentionPassiveScalingSample = {
      ...large,
      mentionsPassiveDelta: {
        ...large.mentionsPassiveDelta,
        planParityErrors: ["includePassive=true Q0 plan drifted under community_message row-read view"],
      },
    }
    const parityFailures = evaluateAttentionPassiveScaling(small, withParityErr)
    expect(parityFailures.some((msg) => msg.includes("mentions_passive_delta(N=200): includePassive=true Q0 plan drifted"))).toBe(true)

    const partialSurfacesSmall: AttentionPassiveScalingSample = {
      ...small,
      mentionsPassiveProbes: makeBaselineCostSummary(3, 3, 300),
      mentionsPassiveDelta: { ...small.mentionsPassiveDelta, sqlCount: 3 },
    }
    const partialSurfacesLarge: AttentionPassiveScalingSample = {
      ...large,
      mentionsPassiveProbes: makeBaselineCostSummary(3, 3, 300),
      mentionsPassiveDelta: { ...large.mentionsPassiveDelta, sqlCount: 3 },
    }
    const partialFailures = evaluateAttentionPassiveScaling(partialSurfacesSmall, partialSurfacesLarge)
    expect(partialFailures.some((msg) => msg.includes("expected 4 dedicated O(1) passive_msg probe queries"))).toBe(true)
    expect(partialFailures.some((msg) => msg.includes("mentions includePassive delta expected 4 passive probe SQLs"))).toBe(true)
  })

  it("P2-3 regression: skips backtick/bracket identifiers and comments in replacePositionalPlaceholders and rejects ?NNN placeholders", () => {
    const rewritten = replacePositionalPlaceholders(
      "SELECT `col?a`, [col?b], \"col?c\", 'val?d' FROM t WHERE x = ? -- ?comment\n /* ?block */ AND y = ?",
    )
    expect(rewritten).toEqual({
      sql: "SELECT `col?a`, [col?b], \"col?c\", 'val?d' FROM t WHERE x = :p0 -- ?comment\n /* ?block */ AND y = :p1",
      count: 2,
    })
    expect(() => replacePositionalPlaceholders("SELECT * FROM t WHERE x = ?1 AND y = ?2")).toThrow(
      /Numbered SQLite placeholder \?1 is not supported/,
    )
  })
})
