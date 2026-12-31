import { describe, expect, it, vi } from "vitest"
import {
  CLIENT_ERROR_KINDS,
  CLIENT_ERROR_PLATFORMS,
  normalizeClientErrorEvent,
  toClientErrorWaeDataPoint,
} from "../../src/client-errors/events"
import {
  ALLOWED_KINDS,
  ALLOWED_PLATFORMS,
  buildClientErrorsReportQueries,
  formatClientErrorsReportMarkdown,
  main as runClientErrorsCli,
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
    expect(queries.topErrors).toContain(
      "blob14 AS update_outcome, blob15 AS install_source, blob16 AS wake_source, "
      + "blob17 AS wake_outcome, blob18 AS notif_stage, blob19 AS notif_outcome, "
      + "blob20 AS boot_detail",
    )
    expect(queries.topErrors).toContain(
      "GROUP BY fingerprint, kind, boundary, surface, error_name, error_code, platform, "
      + "app_version, browser, os, update_outcome, install_source, wake_source, wake_outcome, "
      + "notif_stage, notif_outcome, boot_detail",
    )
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

  it("stays in exact SSOT parity with CLIENT_ERROR_KINDS, CLIENT_ERROR_PLATFORMS, and blob14..20", () => {
    expect([...ALLOWED_KINDS].sort()).toEqual([...CLIENT_ERROR_KINDS].sort())
    expect([...ALLOWED_PLATFORMS].sort()).toEqual([...CLIENT_ERROR_PLATFORMS].sort())

    for (const kind of CLIENT_ERROR_KINDS) {
      const q = buildClientErrorsReportQueries({
        since: "2026-12-01T00:00:00.000Z",
        until: "2026-12-08T00:00:00.000Z",
        kind,
      })
      expect(q.topErrors).toContain(`blob6 = '${kind}'`)
    }

    const baseQuery = buildClientErrorsReportQueries({
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-08T00:00:00.000Z",
    }).topErrors

    const daemonUpdateDp = toClientErrorWaeDataPoint(normalizeClientErrorEvent({
      platform: "desktop_windows",
      kind: "daemon_update_outcome",
      appVersion: "26.12.2903",
      surface: "/c",
      boundary: "daemon_update",
      name: "DaemonUpdateError",
      code: "update_failed",
      message: "update failed",
      state: { updateOutcome: "failed", installSource: "managed", durationMs: 320 },
    }))
    expect(daemonUpdateDp.blobs[13]).toBe("failed")
    expect(daemonUpdateDp.blobs[14]).toBe("managed")
    expect(baseQuery).toContain("blob14 AS update_outcome")
    expect(baseQuery).toContain("blob15 AS install_source")

    const bridgeReusedDp = toClientErrorWaeDataPoint(normalizeClientErrorEvent({
      platform: "desktop_macos",
      kind: "external_bridge_reused",
      appVersion: "26.12.2903",
      surface: "/c",
      boundary: "bridge",
      name: "BridgeReused",
      code: "reused",
      message: "reused",
      state: { updateOutcome: "updated", installSource: "external", durationMs: 40 },
    }))
    expect(bridgeReusedDp.blobs[13]).toBe("updated")
    expect(bridgeReusedDp.blobs[14]).toBe("external")

    const pushWakeDp = toClientErrorWaeDataPoint(normalizeClientErrorEvent({
      platform: "ios",
      kind: "mobile_push_wake",
      appVersion: "26.12.2903",
      surface: "/c",
      boundary: "push",
      name: "PushWakeError",
      code: "peek_failed",
      message: "peek failed",
      state: { wakeSource: "resume", wakeOutcome: "peek_failed", durationMs: 85 },
    }))
    expect(pushWakeDp.blobs[15]).toBe("resume")
    expect(pushWakeDp.blobs[16]).toBe("peek_failed")
    expect(baseQuery).toContain("blob16 AS wake_source")
    expect(baseQuery).toContain("blob17 AS wake_outcome")

    const notifDp = toClientErrorWaeDataPoint(normalizeClientErrorEvent({
      platform: "desktop_macos",
      kind: "notification_pipeline",
      appVersion: "26.12.2903",
      surface: "native",
      boundary: "notif",
      name: "NotifError",
      code: "present_error",
      message: "present error",
      state: { notifStage: "present", notifOutcome: "error", durationMs: 12 },
    }))
    expect(notifDp.blobs[17]).toBe("present")
    expect(notifDp.blobs[18]).toBe("error")
    expect(baseQuery).toContain("blob18 AS notif_stage")
    expect(baseQuery).toContain("blob19 AS notif_outcome")

    const bootDetailDp = toClientErrorWaeDataPoint(normalizeClientErrorEvent({
      platform: "desktop_macos",
      kind: "native_boot_failed",
      appVersion: "26.12.3002",
      surface: "/c",
      boundary: "desktop_runtime_boot",
      name: "Error",
      code: "discovery_unknown",
      message: "discovery unknown",
      state: { stallStage: "bridge_verify", probeReason: "bridge_unavailable" },
    }))
    expect(bootDetailDp.blobs).toHaveLength(20)
    expect(bootDetailDp.blobs[19]).toBe("bridge_verify:bridge_unavailable")
    expect(baseQuery).toContain("blob20 AS boot_detail")

    const crashDetailDp = toClientErrorWaeDataPoint(normalizeClientErrorEvent({
      platform: "ios",
      kind: "native_exception",
      appVersion: "26.12.3002",
      surface: "/other",
      boundary: "ios_metrickit",
      name: "MXCrashDiagnostic",
      code: "metrickit_crash",
      message: "signal=6 exc=6 code=0",
      stack: ["Alook [550E8400-E29B-41D4-A716-446655440000] +0x1a2b3c"],
    }))
    expect(crashDetailDp.blobs).toHaveLength(20)
    expect(crashDetailDp.blobs[19]).toBe("sig6:exc6:Alook+0x1a2b3c")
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

  it("formats Markdown report hiding empty optional blob14..20 columns and surfacing populated ones cleanly", () => {
    const baseReport = {
      window: {
        dataset: "alook_client_errors",
        since: "2026-12-01T00:00:00.000Z",
        until: "2026-12-08T00:00:00.000Z",
        version: "26.12.2903",
        compare: null,
        platform: null,
        kind: null,
        browser: null,
        os: null,
      },
      maxSampleInterval: 1,
      topErrors: [
        {
          fingerprint: "fp_js_1",
          kind: "js_error",
          boundary: "window",
          surface: "/c",
          error_name: "TypeError",
          error_code: "null_ref",
          platform: "web",
          app_version: "26.12.2903",
          browser: "chrome/134",
          os: "macos",
          update_outcome: "",
          install_source: "",
          wake_source: "",
          wake_outcome: "",
          notif_stage: "",
          notif_outcome: "",
          boot_detail: "",
          events: 5,
          max_sample_interval: 1,
        },
      ],
      byPlatformVersion: [],
      byBrowserOs: [],
      dailyTrend: [],
    }

    const mdPlain = formatClientErrorsReportMarkdown(baseReport)
    expect(mdPlain).toContain("# Client Error Telemetry Report (2026-12-01T00:00:00.000Z .. 2026-12-08T00:00:00.000Z, v26.12.2903)")
    expect(mdPlain).toContain("_No rows in window._")
    expect(mdPlain).not.toContain("update_outcome")
    expect(mdPlain).not.toContain("install_source")
    expect(mdPlain).not.toContain("wake_source")
    expect(mdPlain).not.toContain("wake_outcome")
    expect(mdPlain).not.toContain("notif_stage")
    expect(mdPlain).not.toContain("notif_outcome")
    expect(mdPlain).not.toContain("boot_detail")

    const mdPopulated = formatClientErrorsReportMarkdown({
      ...baseReport,
      window: { ...baseReport.window, version: null },
      topErrors: [
        {
          ...baseReport.topErrors[0],
          fingerprint: "fp_upd_1",
          kind: "daemon_update_outcome",
          update_outcome: "failed",
          install_source: "managed",
        },
        {
          ...baseReport.topErrors[0],
          fingerprint: "fp_notif_1",
          kind: "notification_pipeline",
          notif_stage: "present",
          notif_outcome: "error",
        },
        {
          ...baseReport.topErrors[0],
          fingerprint: "fp_boot_1",
          kind: "native_boot_failed",
          boot_detail: "bridge_verify:bridge_unavailable",
        },
      ],
      versionCompare: [
        {
          app_version: "26.12.2903",
          platform: "desktop_macos",
          kind: "notification_pipeline",
          boundary: "notif",
          fingerprint: "fp_notif_1",
          error_name: "NotifError",
          error_code: "present_error",
          events: 3,
        },
      ],
    })
    expect(mdPopulated).toContain("update_outcome | install_source | notif_stage | notif_outcome | boot_detail")
    expect(mdPopulated).not.toContain("wake_source")
    expect(mdPopulated).not.toContain("wake_outcome")
    expect(mdPopulated).toContain("| failed | managed |  |  |  | 5 | 1 |")
    expect(mdPopulated).toContain("|  |  | present | error |  | 5 | 1 |")
    expect(mdPopulated).toContain("|  |  |  |  | bridge_verify:bridge_unavailable | 5 | 1 |")
    expect(mdPopulated).toContain("## 5. Version Release Comparison")
  })

  it("executes CLI modes (--sql-only, --json, Markdown) via main", async () => {
    const out: string[] = []
    const write = (line: string) => { out.push(line) }
    const runner = vi.fn(async () => [])
    await runClientErrorsCli(["--days", "1", "--sql-only"], runner, write)
    expect(JSON.parse(out[0]!)).toHaveProperty("topErrors")

    out.length = 0
    await runClientErrorsCli(["--days", "1", "--json"], runner, write)
    expect(JSON.parse(out[0]!)).toMatchObject({ topErrors: [], maxSampleInterval: 1 })

    out.length = 0
    await runClientErrorsCli(["--days", "1"], runner, write)
    expect(out[0]).toContain("# Client Error Telemetry Report")
  })
})
