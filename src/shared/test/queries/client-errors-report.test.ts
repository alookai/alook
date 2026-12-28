import { describe, expect, it, vi } from "vitest"
import {
  buildClientErrorsReportQueries,
  parseClientErrorsCliArgs,
  queryClientErrorsWaeSql,
  runClientErrorsReport,
  // @ts-expect-error -- runtime ESM report script tested directly offline
} from "../../../../scripts/analytics/client-errors-report.mjs"

describe("client-errors-report.mjs CLI & WAE SQL builder", () => {
  it("builds _sample_interval-weighted ClickHouse WAE SQL queries with zero CASE WHEN and zero user/actor IDs", () => {
    const queries = buildClientErrorsReportQueries({
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-21T00:00:00.000Z",
      version: "0.1.110",
      compare: ["0.1.109", "0.1.110"],
      platform: "web",
      kind: "ui_load_failed",
      browser: "chrome/134",
      os: "macos",
      dataset: "alook_client_errors",
      limit: 25,
    })

    for (const sql of Object.values(queries) as string[]) {
      expect(sql).toContain("FORMAT JSON")
      expect(sql).toContain("FROM alook_client_errors")
      expect(sql).toContain("SUM(_sample_interval)")
      expect(sql).not.toMatch(/\bCASE\s+WHEN\b/i)
      expect(sql).not.toContain("actor_id")
      expect(sql).not.toContain("user_id")
      expect(sql).toContain("toDateTime('2026-12-01 00:00:00')")
      expect(sql).toContain("toDateTime('2026-12-21 00:00:00')")
      expect(sql).toContain("blob1 = 'web'")
      expect(sql).toContain("blob6 = 'ui_load_failed'")
      expect(sql).toContain("blob12 = 'chrome/134'")
      expect(sql).toContain("blob13 = 'macos'")
      expect(sql).toContain("LIMIT 25")
    }
    expect(queries.topErrors).toContain("blob8 AS fingerprint")
    expect(queries.topErrors).toContain("blob12 AS browser, blob13 AS os")
    expect(queries.topErrors).toContain("blob2 = '0.1.110'")
    expect(queries.byPlatformVersion).toContain("blob3 AS web_build_id")
    expect(queries.byBrowserOs).toContain("blob12 AS browser, blob13 AS os")
    expect(queries.dailyTrend).toContain("INTERVAL '1' DAY, 'Asia/Shanghai'")
    expect(queries.versionCompare).toContain("blob2 IN ('0.1.109', '0.1.110')")

    for (const nativeKind of ["rust_panic", "webview_terminated", "native_exception", "native_boot_failed", "updater_failed"]) {
      const nativeQueries = buildClientErrorsReportQueries({
        since: "2026-12-01T00:00:00.000Z",
        until: "2026-12-08T00:00:00.000Z",
        platform: "desktop_macos",
        kind: nativeKind,
        browser: "native_shell",
        os: "macos/15",
      })
      expect(nativeQueries.topErrors).toContain(`blob6 = '${nativeKind}'`)
      expect(nativeQueries.topErrors).toContain("blob12 = 'native_shell'")
      expect(nativeQueries.topErrors).toContain("blob13 = 'macos/15'")
    }
  })

  it("rejects SQL injection, invalid filters, >90-day windows, and unknown flags", () => {
    const base = { since: "2026-12-01T00:00:00.000Z", until: "2026-12-08T00:00:00.000Z" }
    expect(() => buildClientErrorsReportQueries({ ...base, dataset: "bad; DROP TABLE x" })).toThrow(/dataset/i)
    expect(() => buildClientErrorsReportQueries({ ...base, version: "0.1.1' OR '1'='1" })).toThrow(/version/i)
    expect(() => buildClientErrorsReportQueries({ ...base, compare: ["0.1.1", "bad;ver"] })).toThrow(/compare/i)
    expect(() => buildClientErrorsReportQueries({ ...base, platform: "windows95" })).toThrow(/platform/i)
    expect(() => buildClientErrorsReportQueries({ ...base, kind: "arbitrary_kind" })).toThrow(/kind/i)
    expect(() => buildClientErrorsReportQueries({ ...base, browser: "chrome' OR '1'='1" })).toThrow(/browser/i)
    expect(() => buildClientErrorsReportQueries({ ...base, os: "macos; DROP TABLE x" })).toThrow(/os/i)
    expect(() => buildClientErrorsReportQueries({ since: "2026-09-01T00:00:00.000Z", until: "2026-12-21T00:00:00.000Z" })).toThrow(/90-day/)
    expect(() => buildClientErrorsReportQueries({ since: "2026-12-10T00:00:00.000Z", until: "2026-12-01T00:00:00.000Z" })).toThrow(/90-day/)

    const parsed = parseClientErrorsCliArgs([
      "--since", "2026-12-01",
      "--until", "2026-12-07",
      "--version", "0.1.110",
      "--compare", "0.1.109", "0.1.110",
      "--platform", "web",
      "--kind", "ui_retry",
      "--browser", "safari/18",
      "--os", "ios/18",
      "--limit", "20",
      "--sql-only",
    ])
    expect(parsed).toMatchObject({
      dataset: "alook_client_errors",
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-08T00:00:00.000Z",
      version: "0.1.110",
      compare: ["0.1.109", "0.1.110"],
      platform: "web",
      kind: "ui_retry",
      browser: "safari/18",
      os: "ios/18",
      limit: 20,
      sqlOnly: true,
    })
    expect(() => parseClientErrorsCliArgs(["--days", "91"])).toThrow(/1 and 90/)
    expect(() => parseClientErrorsCliArgs(["--bogus"])).toThrow(/Unknown flag/)
  })

  it("runs report queries via runner and handles Cloudflare WAE SQL HTTP responses", async () => {
    const runner = vi.fn(async (sql: string) => (
      sql.includes("blob8 AS fingerprint") && sql.includes("max_sample_interval")
        ? [{ fingerprint: "fp_1234567890abcdef", kind: "chunk_load", browser: "chrome/134", os: "macos", events: 14, max_sample_interval: 2 }]
        : []
    ))
    const report = await runClientErrorsReport({
      dataset: "alook_client_errors",
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-08T00:00:00.000Z",
      version: null,
      compare: ["0.1.109", "0.1.110"],
      platform: null,
      kind: null,
      browser: null,
      os: null,
      limit: 50,
    }, runner)
    expect(runner).toHaveBeenCalledTimes(5)
    expect(report.maxSampleInterval).toBe(2)
    expect(report.topErrors).toHaveLength(1)
    expect(report.byBrowserOs).toEqual([])
    expect(report.versionCompare).toEqual([])

    await expect(queryClientErrorsWaeSql("SELECT 1", { accountId: "", apiToken: "" })).rejects.toThrow(/CLOUDFLARE_ACCOUNT_ID/)
    const okFetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ events: 7 }] }), { status: 200 }))
    expect(await queryClientErrorsWaeSql("SELECT 1", { accountId: "acc_1", apiToken: "tok_1", fetchImpl: okFetch as unknown as typeof fetch }))
      .toEqual([{ events: 7 }])
    const errFetch = vi.fn(async () => new Response("bad query", { status: 400 }))
    await expect(queryClientErrorsWaeSql("BAD", { accountId: "acc_1", apiToken: "tok_1", fetchImpl: errFetch as unknown as typeof fetch }))
      .rejects.toThrow(/400/)
  })
})
