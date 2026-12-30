#!/usr/bin/env node
import { fileURLToPath } from "node:url";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const DATASET_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const BROWSER_OS_FILTER_RE = /^[a-z0-9_./-]{1,32}$/;
export const ALLOWED_PLATFORMS = new Set([
  "web",
  "desktop_macos",
  "desktop_windows",
  "desktop_linux",
  "ios",
  "android",
]);
export const ALLOWED_KINDS = new Set([
  "js_error",
  "unhandled_rejection",
  "react_boundary",
  "chunk_load",
  "sw_update_failed",
  "boot_stall",
  "ui_load_failed",
  "ui_retry",
  "agent_runtime_error",
  "sync_online_reconciled",
  "boot_timing",
  "webview_terminated",
  "rust_panic",
  "native_exception",
  "native_boot_failed",
  "updater_failed",
  "daemon_lifecycle_event",
  "daemon_update_outcome",
  "external_bridge_reused",
  "api_request_failed",
  "mobile_push_wake",
  "notification_pipeline",
]);
const OPTIONAL_DETAIL_COLS = new Set([
  "update_outcome",
  "install_source",
  "wake_source",
  "wake_outcome",
  "notif_stage",
  "notif_outcome",
  "boot_detail",
]);
const DAY_MS = 86_400_000;

const nextUtcDayIso = (d) => {
  const [y, m, day] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, day + 1)).toISOString();
};
const toWaeDateTime = (iso) => iso.slice(0, 19).replace("T", " ");

export function buildClientErrorsReportQueries({
  dataset = "alook_client_errors",
  since,
  until,
  version = null,
  compare = null,
  platform = null,
  kind = null,
  browser = null,
  os = null,
  limit = 50,
}) {
  if (!DATASET_RE.test(dataset)) throw new Error(`invalid dataset name: ${dataset}`);
  if (!ISO_TS_RE.test(since) || !ISO_TS_RE.test(until)) throw new Error("since and until must be ISO UTC timestamps");
  const span = Date.parse(until) - Date.parse(since);
  if (span <= 0 || span > 90 * DAY_MS) throw new Error("window must be positive and within 90-day WAE retention");
  if (version !== null && !VERSION_RE.test(version)) throw new Error(`invalid version filter: ${version}`);
  if (compare !== null && (!Array.isArray(compare) || compare.length !== 2 || !VERSION_RE.test(compare[0]) || !VERSION_RE.test(compare[1]))) {
    throw new Error("compare requires two valid versions");
  }
  if (platform !== null && !ALLOWED_PLATFORMS.has(platform)) throw new Error(`invalid platform filter: ${platform}`);
  if (kind !== null && !ALLOWED_KINDS.has(kind)) throw new Error(`invalid kind filter: ${kind}`);
  if (browser !== null && !BROWSER_OS_FILTER_RE.test(browser)) throw new Error(`invalid browser filter: ${browser}`);
  if (os !== null && !BROWSER_OS_FILTER_RE.test(os)) throw new Error(`invalid os filter: ${os}`);

  const lim = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
  const clauses = [
    `timestamp >= toDateTime('${toWaeDateTime(since)}')`,
    `timestamp < toDateTime('${toWaeDateTime(until)}')`,
  ];
  if (platform !== null) clauses.push(`blob1 = '${platform}'`);
  if (kind !== null) clauses.push(`blob6 = '${kind}'`);
  if (browser !== null) clauses.push(`blob12 = '${browser}'`);
  if (os !== null) clauses.push(`blob13 = '${os}'`);

  const baseWhere = clauses.join(" AND ");
  const where = version !== null ? `${baseWhere} AND blob2 = '${version}'` : baseWhere;
  const day = `toStartOfInterval(timestamp, INTERVAL '1' DAY, 'Asia/Shanghai')`;

  const queries = {
    topErrors:
      "SELECT blob8 AS fingerprint, blob6 AS kind, blob7 AS boundary, blob5 AS surface, "
      + "blob9 AS error_name, blob10 AS error_code, blob1 AS platform, blob2 AS app_version, "
      + "blob12 AS browser, blob13 AS os, blob14 AS update_outcome, blob15 AS install_source, "
      + "blob16 AS wake_source, blob17 AS wake_outcome, blob18 AS notif_stage, "
      + "blob19 AS notif_outcome, blob20 AS boot_detail, SUM(_sample_interval) AS events, "
      + `MAX(_sample_interval) AS max_sample_interval FROM ${dataset} WHERE ${where} `
      + "GROUP BY fingerprint, kind, boundary, surface, error_name, error_code, platform, "
      + "app_version, browser, os, update_outcome, install_source, wake_source, wake_outcome, "
      + `notif_stage, notif_outcome, boot_detail ORDER BY events DESC LIMIT ${lim} FORMAT JSON`,
    byPlatformVersion: `SELECT blob1 AS platform, blob2 AS app_version, blob3 AS web_build_id, blob6 AS kind, SUM(_sample_interval) AS events, MAX(_sample_interval) AS max_sample_interval FROM ${dataset} WHERE ${where} GROUP BY platform, app_version, web_build_id, kind ORDER BY events DESC LIMIT ${lim} FORMAT JSON`,
    byBrowserOs: `SELECT blob12 AS browser, blob13 AS os, blob1 AS platform, blob6 AS kind, SUM(_sample_interval) AS events, MAX(_sample_interval) AS max_sample_interval FROM ${dataset} WHERE ${where} GROUP BY browser, os, platform, kind ORDER BY events DESC LIMIT ${lim} FORMAT JSON`,
    dailyTrend: `SELECT ${day} AS day_utc8, blob1 AS platform, blob2 AS app_version, blob6 AS kind, SUM(_sample_interval) AS events FROM ${dataset} WHERE ${where} GROUP BY day_utc8, platform, app_version, kind ORDER BY day_utc8 DESC, events DESC LIMIT ${lim} FORMAT JSON`,
  };
  if (compare) {
    queries.versionCompare = `SELECT blob2 AS app_version, blob1 AS platform, blob6 AS kind, blob7 AS boundary, blob8 AS fingerprint, blob9 AS error_name, blob10 AS error_code, SUM(_sample_interval) AS events FROM ${dataset} WHERE ${baseWhere} AND blob2 IN ('${compare[0]}', '${compare[1]}') GROUP BY app_version, platform, kind, boundary, fingerprint, error_name, error_code ORDER BY events DESC, app_version ASC LIMIT ${lim} FORMAT JSON`;
  }
  return queries;
}

export async function queryClientErrorsWaeSql(
  sql,
  {
    accountId = process.env.CLOUDFLARE_ACCOUNT_ID,
    apiToken = process.env.CLOUDFLARE_API_TOKEN,
    fetchImpl = fetch,
  } = {},
) {
  if (!accountId || !apiToken) throw new Error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required");
  const res = await fetchImpl(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/analytics_engine/sql`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "text/plain" },
      body: sql,
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!res.ok) throw new Error(`WAE SQL error (${res.status}): ${await res.text()}`);
  const payload = await res.json();
  return Array.isArray(payload?.data) ? payload.data : [];
}

export function parseClientErrorsCliArgs(argv, now = new Date()) {
  let days = 7;
  let since = null;
  let until = now.toISOString();
  let version = null;
  let compare = null;
  let platform = null;
  let kind = null;
  let browser = null;
  let os = null;
  let limit = 50;
  let dataset = "alook_client_errors";
  let json = false;
  let sqlOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") json = true;
    else if (arg === "--sql-only") sqlOnly = true;
    else if (arg === "--days") days = Number(argv[++i]);
    else if (arg === "--since") since = argv[++i];
    else if (arg === "--until") until = argv[++i];
    else if (arg === "--version") version = argv[++i];
    else if (arg === "--platform") platform = argv[++i];
    else if (arg === "--kind") kind = argv[++i];
    else if (arg === "--browser") browser = argv[++i];
    else if (arg === "--os") os = argv[++i];
    else if (arg === "--limit") limit = Number(argv[++i]);
    else if (arg === "--dataset") dataset = argv[++i];
    else if (arg === "--compare") compare = [argv[++i], argv[++i]];
    else throw new Error(`Unknown flag: ${arg}`);
  }
  if (since && ISO_DATE_RE.test(since)) since = `${since}T00:00:00.000Z`;
  if (until && ISO_DATE_RE.test(until)) until = nextUtcDayIso(until);
  if (!since) {
    if (!Number.isFinite(days) || days <= 0 || days > 90) throw new Error("days must be between 1 and 90");
    since = new Date(Date.parse(until) - days * DAY_MS).toISOString();
  }
  return { dataset, since, until, version, compare, platform, kind, browser, os, limit, json, sqlOnly };
}

const formatTable = (rows) => {
  if (!rows?.length) return "_No rows in window._";
  const cols = Object.keys(rows[0]).filter(
    (c) => !OPTIONAL_DETAIL_COLS.has(c) || rows.some((r) => String(r[c] ?? "") !== ""),
  );
  return [
    `| ${cols.join(" | ")} |`,
    `| ${cols.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${cols.map((c) => String(r[c] ?? "")).join(" | ")} |`),
  ].join("\n");
};

export function formatClientErrorsReportMarkdown(r) {
  const sections = [
    ["1. Top Client Errors", r.topErrors],
    ["2. Errors by Platform, Version & Build", r.byPlatformVersion],
    ["3. Errors by Browser & OS", r.byBrowserOs],
    ["4. Daily Trend (UTC+8)", r.dailyTrend],
    ...(r.versionCompare ? [["5. Version Release Comparison", r.versionCompare]] : []),
  ];
  const ver = r.window.version ? `, v${r.window.version}` : "";
  const note =
    `_Note: Counts are weighted by \`_sample_interval\` (max=${r.maxSampleInterval}); `
    + "records contain zero user or actor identifiers._";
  return [
    `# Client Error Telemetry Report (${r.window.since} .. ${r.window.until}${ver})`,
    ...sections.map(([title, rows]) => `## ${title}\n${formatTable(rows)}`),
    note,
  ].join("\n\n");
}

export async function runClientErrorsReport(opts, runner = queryClientErrorsWaeSql) {
  const q = buildClientErrorsReportQueries(opts);
  const [topErrors, byPlatformVersion, byBrowserOs, dailyTrend, versionCompare] = await Promise.all([
    runner(q.topErrors),
    runner(q.byPlatformVersion),
    runner(q.byBrowserOs),
    runner(q.dailyTrend),
    q.versionCompare ? runner(q.versionCompare) : Promise.resolve(null),
  ]);
  const maxSampleInterval = topErrors.reduce((m, r) => Math.max(m, Number(r.max_sample_interval) || 1), 1);
  return {
    window: {
      dataset: opts.dataset,
      since: opts.since,
      until: opts.until,
      version: opts.version,
      compare: opts.compare,
      platform: opts.platform,
      kind: opts.kind,
      browser: opts.browser ?? null,
      os: opts.os ?? null,
    },
    maxSampleInterval,
    topErrors,
    byPlatformVersion,
    byBrowserOs,
    dailyTrend,
    ...(versionCompare ? { versionCompare } : {}),
  };
}

export async function main(argv = process.argv.slice(2), runner = queryClientErrorsWaeSql, write = console.log) {
  const opts = parseClientErrorsCliArgs(argv);
  if (opts.sqlOnly) {
    write(JSON.stringify(buildClientErrorsReportQueries(opts), null, 2));
    return;
  }
  const r = await runClientErrorsReport(opts, runner);
  if (opts.json) {
    write(JSON.stringify(r, null, 2));
    return;
  }
  write(formatClientErrorsReportMarkdown(r));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
