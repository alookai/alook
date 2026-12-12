import { writeFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import {
  PASSIVE_SCALING_LARGE_N,
  PASSIVE_SCALING_SMALL_N,
  createPassiveUnreadScalingFixture,
  evaluateAttentionPassiveScaling,
  measureCapturedSqlCost,
  type AttentionPassiveScalingSample,
  type SqlCostSummary,
} from "./attention-passive-scaling-budget"
import {
  assertHotPathBudgets,
  formatHotPathBudgetTable,
  runHotPathBudgets,
  type HotPathPresetName,
} from "./hot-path-budgets"

function makeZeroCostSummary(sqlCount = 1): SqlCostSummary {
  return {
    sqlCount,
    messageRowsRead: 1,
    vmSteps: 100,
    fullscanSteps: 0,
    perQueryMessageRowsRead: [1],
    perQueryVmSteps: [100],
    planParityErrors: [],
  }
}

describe("db-query-check hot-path budgets", () => {
  it("enforces deterministic SQL-count, zero-write, index-plan, and passive unread scaling budgets on real production queries", async () => {
    const preset: HotPathPresetName = process.env.ALOOK_DB_QUERY_BENCH === "1" ? "bench" : "ci"
    const report = await runHotPathBudgets(preset)
    const benchOut = process.env.ALOOK_DB_QUERY_BENCH_OUT?.trim()
    if (benchOut) {
      writeFileSync(benchOut, JSON.stringify(report, null, 2) + "\n")
    }
    if (preset === "bench") {
      console.log("\n" + formatHotPathBudgetTable(report) + "\n")
    }
    assertHotPathBudgets(report)
    expect(report.budgets).toHaveLength(17)
    expect(report.budgets.some((budget) => budget.id === "attention.passive_unread_scaling" && budget.pass)).toBe(true)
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

  it("positive control: rejects PR #2005 R1 muted GROUP BY + COUNT(*) O(N) unread row-read & VM-step amplification", () => {
    const r1MutedGroupBySql = `
      SELECT
        c.id AS channel_id,
        MAX(m.created_at) AS last_message_at,
        MAX(m.seq) AS last_unread_seq,
        COUNT(*) AS unread_count
      FROM community_channel c
      LEFT JOIN community_read_state rs ON rs.channel_id = c.id AND rs.user_id = ?
      CROSS JOIN community_message m
      WHERE c.id = ?
        AND m.channel_id = c.id
        AND m.deleted_at IS NULL
        AND COALESCE(m.type, 'default') != 'system'
        AND m.author_id != ?
        AND m.seq > COALESCE(rs.last_read_seq, 0)
      GROUP BY c.id
    `
    const measureAt = (n: number): AttentionPassiveScalingSample => {
      const fixture = createPassiveUnreadScalingFixture(n, "nothing")
      try {
        const mutedProjection = measureCapturedSqlCost(fixture.sqlite, [
          { sql: r1MutedGroupBySql, params: ["viewer", "ch_muted_rs", "viewer"] },
        ])
        return {
          n,
          mutedProjection,
          mentionsProjection: makeZeroCostSummary(1),
          mentionsPassiveProbes: makeZeroCostSummary(1),
          mentionsPassiveDelta: { sqlCount: 1, messageRowsRead: 1, vmSteps: 100, fullscanSteps: 0 },
        }
      } finally {
        fixture.sqlite.close()
      }
    }

    const small = measureAt(PASSIVE_SCALING_SMALL_N)
    const large = measureAt(PASSIVE_SCALING_LARGE_N)
    expect(small.mutedProjection.messageRowsRead).toBe(PASSIVE_SCALING_SMALL_N)
    expect(large.mutedProjection.messageRowsRead).toBe(PASSIVE_SCALING_LARGE_N)
    if (small.mutedProjection.vmSteps !== null && large.mutedProjection.vmSteps !== null) {
      expect(large.mutedProjection.vmSteps).toBeGreaterThan(small.mutedProjection.vmSteps * 5)
    }

    const failures = evaluateAttentionPassiveScaling(small, large)
    expect(failures.some((msg) => msg.includes("muted attention projection") && msg.includes("community_message"))).toBe(true)
    if (small.mutedProjection.vmSteps !== null && large.mutedProjection.vmSteps !== null) {
      expect(failures.some((msg) => msg.includes("muted attention projection SQLite VM steps"))).toBe(true)
    }
  })

  it("positive control: rejects PR #2005 R1 mentions-passive 4x correlated EXISTS in SELECT O(N) VM-step amplification", () => {
    const activeMentionsOnlySql = `
      SELECT
        c.id AS channel_id,
        MAX(m.seq) AS last_unread_seq,
        COUNT(*) AS unread_count
      FROM community_channel c
      LEFT JOIN community_read_state rs ON rs.channel_id = c.id AND rs.user_id = ?
      CROSS JOIN community_message m
      WHERE c.id = ?
        AND m.channel_id = c.id
        AND m.deleted_at IS NULL
        AND COALESCE(m.type, 'default') != 'system'
        AND m.author_id != ?
        AND m.seq > COALESCE(rs.last_read_seq, 0)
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
      LEFT JOIN community_read_state rs ON rs.channel_id = c.id AND rs.user_id = ?
      CROSS JOIN community_message m
      WHERE c.id = ?
        AND m.channel_id = c.id
        AND m.deleted_at IS NULL
        AND COALESCE(m.type, 'default') != 'system'
        AND m.author_id != ?
        AND m.seq > COALESCE(rs.last_read_seq, 0)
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
        return {
          n,
          mutedProjection: makeZeroCostSummary(1),
          mentionsProjection: passiveOn,
          mentionsPassiveProbes: { ...makeZeroCostSummary(0), sqlCount: 0, messageRowsRead: 0, vmSteps: 0 },
          mentionsPassiveDelta: {
            sqlCount: passiveOn.sqlCount - passiveOff.sqlCount,
            messageRowsRead: passiveOn.messageRowsRead - passiveOff.messageRowsRead,
            vmSteps: passiveOn.vmSteps !== null && passiveOff.vmSteps !== null ? passiveOn.vmSteps - passiveOff.vmSteps : null,
            fullscanSteps:
              passiveOn.fullscanSteps !== null && passiveOff.fullscanSteps !== null
                ? passiveOn.fullscanSteps - passiveOff.fullscanSteps
                : null,
          },
        }
      } finally {
        fixture.sqlite.close()
      }
    }

    const small = measureAt(PASSIVE_SCALING_SMALL_N)
    const large = measureAt(PASSIVE_SCALING_LARGE_N)
    const failures = evaluateAttentionPassiveScaling(small, large)
    expect(failures.some((msg) => msg.includes("dedicated O(1) passive_msg probe"))).toBe(true)
    if (small.mentionsPassiveDelta.vmSteps !== null && large.mentionsPassiveDelta.vmSteps !== null) {
      expect(large.mentionsPassiveDelta.vmSteps).toBeGreaterThan(small.mentionsPassiveDelta.vmSteps * 5)
      expect(failures.some((msg) => msg.includes("mentions includePassive delta SQLite VM steps"))).toBe(true)
    }
  })
})
