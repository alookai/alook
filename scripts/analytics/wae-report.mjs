#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const DATASET_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const RETENTION_OFFSETS = [1, 3, 7, 14, 30];
const DAILY_ACTIVITY_LIMIT = 100_000;
const D1_DB_NAME = "alook-app";
const DAY_MS = 86_400_000;

const nextUtcDayIso = (d) => { const [y, m, day] = d.split("-").map(Number); return new Date(Date.UTC(y, m - 1, day + 1)).toISOString(); };
const toWaeDateTime = (iso) => iso.slice(0, 19).replace("T", " ");
const utc8Day = (raw) => String(raw ?? "").slice(0, 10);
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const diffDays = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);

export function buildWaeReportQueries({ dataset = "alook_analytics", since, until, version = null, compare = null, limit = 50 }) {
  if (!DATASET_RE.test(dataset)) throw new Error(`invalid dataset name: ${dataset}`);
  if (!ISO_TS_RE.test(since) || !ISO_TS_RE.test(until)) throw new Error("since and until must be ISO UTC timestamps");
  const span = Date.parse(until) - Date.parse(since);
  if (span <= 0 || span > 90 * DAY_MS) throw new Error("window must be positive and within 90-day WAE retention");
  if (version !== null && !VERSION_RE.test(version)) throw new Error(`invalid version filter: ${version}`);
  if (compare !== null && (!Array.isArray(compare) || compare.length !== 2 || !VERSION_RE.test(compare[0]) || !VERSION_RE.test(compare[1]))) throw new Error("compare requires two valid versions");
  const lim = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
  const timeWhere = `timestamp >= toDateTime('${toWaeDateTime(since)}') AND timestamp < toDateTime('${toWaeDateTime(until)}')`;
  const where = version !== null ? `${timeWhere} AND blob6 = '${version}'` : timeWhere;
  const dauWhere = `${where} AND blob1 = 'activity' AND blob2 = 'dau.ping' AND blob3 != '' AND blob3 NOT LIKE 'anon_%'`;
  const day = `toStartOfInterval(timestamp, INTERVAL '1' DAY, 'Asia/Shanghai')`;
  const distinctIf = (cond, negCond) => `(COUNT(DISTINCT if(${cond}, blob3, '')) - MAX(if(${negCond}, 1, 0)))`;
  const uniq = `(COUNT(DISTINCT blob3) - MAX(if(blob3 = '', 1, 0)))`;
  const uniqReg = distinctIf("blob3 != '' AND blob3 NOT LIKE 'anon_%'", "blob3 = '' OR blob3 LIKE 'anon_%'");
  const uniqAnon = distinctIf("blob3 LIKE 'anon_%'", "blob3 NOT LIKE 'anon_%'");
  const isFail = "blob9 IN ('error', 'timeout')";
  const notFail = "blob9 NOT IN ('error', 'timeout')";
  const uniqFail = distinctIf(`${isFail} AND blob3 != ''`, `${notFail} OR blob3 = ''`);
  const q = (p, alias, col = "double1") =>
    `ROUND(quantileExactWeighted(${p})(${col}, _sample_interval), 1) AS ${alias}`;
  const lifecycleColsA = "blob2 AS event_name, blob7 AS surface, blob8 AS target, blob9 AS outcome";
  const lifecycleColsB = "blob10 AS error_code, blob4 AS client_type, blob5 AS platform, blob6 AS app_version";
  const worstFrameCols = `${q(0.9, "worst_frame_p90_ms", "double2")},
    ${q(0.99, "worst_frame_p99_ms", "double2")}, ROUND(MAX(double2), 1) AS worst_frame_max_ms`;
  const queries = {
    dauByClientVersion: `SELECT ${day} AS day_utc8, blob4 AS client_type, blob6 AS app_version, COUNT(DISTINCT blob3) AS dau, SUM(_sample_interval) AS pings, MAX(_sample_interval) AS max_sample_interval FROM ${dataset} WHERE ${dauWhere} GROUP BY day_utc8, client_type, app_version ORDER BY day_utc8 DESC, dau DESC LIMIT ${lim} FORMAT JSON`,
    dailyUserActivity: `SELECT ${day} AS day_utc8, blob3 AS actor_id, blob4 AS client_type, blob6 AS app_version FROM ${dataset} WHERE ${dauWhere} GROUP BY day_utc8, actor_id, client_type, app_version ORDER BY day_utc8 ASC, client_type ASC, app_version ASC LIMIT ${DAILY_ACTIVITY_LIMIT} FORMAT JSON`,
    interactions: `SELECT blob2 AS event_name, blob7 AS surface, blob8 AS target, blob4 AS client_type, blob5 AS platform, SUM(_sample_interval) AS events, ${uniq} AS unique_actors, ${uniqReg} AS registered_users, ${uniqAnon} AS anon_actors FROM ${dataset} WHERE ${where} AND blob1 = 'interaction' GROUP BY event_name, surface, target, client_type, platform ORDER BY events DESC LIMIT ${lim} FORMAT JSON`,
    operations: `SELECT blob2 AS op_name, blob7 AS surface, blob4 AS client_type, blob5 AS platform, blob6 AS app_version,
      SUM(_sample_interval) AS total, ${uniqReg} AS registered_users,
      SUM(if(${isFail}, _sample_interval, 0)) AS failures,
      ROUND(100.0 * SUM(if(${isFail}, _sample_interval, 0)) / SUM(_sample_interval), 2) AS fail_pct,
      SUM(if(blob9 = 'cancelled', _sample_interval, 0)) AS cancelled, ${uniqFail} AS affected_actors,
      ${q(0.5, "p50_ms")}, ${q(0.9, "p90_ms")}, ${q(0.95, "p95_ms")}, ${q(0.99, "p99_ms")},
      ${worstFrameCols}
      FROM ${dataset} WHERE ${where} AND blob1 = 'operation'
      GROUP BY op_name, surface, client_type, platform, app_version ORDER BY total DESC LIMIT ${lim} FORMAT JSON`,
    uiSpans: `SELECT blob7 AS parent_op, blob2 AS span_name, blob8 AS phase, blob4 AS client_type,
      blob6 AS app_version, SUM(_sample_interval) AS spans, ${uniqReg} AS registered_users,
      ${q(0.5, "p50_ms")}, ${q(0.9, "p90_ms")}, ${q(0.95, "p95_ms")}, ${q(0.99, "p99_ms")},
      ${worstFrameCols}
      FROM ${dataset} WHERE ${where} AND blob1 = 'operation' AND blob2 LIKE 'ui.span.%'
      GROUP BY parent_op, span_name, phase, client_type, app_version
      ORDER BY parent_op ASC, spans DESC LIMIT ${lim} FORMAT JSON`,
    topOperationErrors: `SELECT blob2 AS op_name, blob7 AS surface, blob8 AS target, blob10 AS error_code,
      blob12 AS end_reason, blob4 AS client_type, blob5 AS platform, blob6 AS app_version,
      SUM(_sample_interval) AS failures, ${uniq} AS affected_actors, ${uniqReg} AS affected_registered_users
      FROM ${dataset} WHERE ${where} AND blob1 = 'operation' AND ${isFail}
      GROUP BY op_name, surface, target, error_code, end_reason, client_type, platform, app_version
      ORDER BY failures DESC LIMIT ${lim} FORMAT JSON`,
    daemonDesktopAnomalies: `SELECT blob1 AS kind, blob4 AS client_type, blob5 AS platform, blob2 AS event_name,
      blob7 AS surface, blob8 AS target, blob9 AS outcome, blob10 AS error_code, blob12 AS end_reason,
      blob6 AS app_version, SUM(_sample_interval) AS failures, ${uniq} AS affected_actors,
      ${q(0.5, "p50_ms")}, ${q(0.9, "p90_ms")}, ${q(0.95, "p95_ms")}
      FROM ${dataset} WHERE ${where} AND blob1 IN ('operation', 'lifecycle')
      AND blob4 IN ('daemon', 'desktop') AND ${isFail}
      GROUP BY kind, client_type, platform, event_name, surface, target, outcome, error_code, end_reason, app_version
      ORDER BY failures DESC LIMIT ${lim} FORMAT JSON`,
    upgradeRecovery: `SELECT blob8 AS target, blob9 AS outcome, blob10 AS error_code, blob4 AS client_type,
      blob6 AS app_version, SUM(_sample_interval) AS events, ${uniq} AS unique_actors,
      ${q(0.5, "p50_ms")}, ${q(0.9, "p90_ms")}, ${q(0.95, "p95_ms")}
      FROM ${dataset} WHERE ${where} AND blob1 = 'lifecycle' AND blob2 = 'upgrade.recovery'
      GROUP BY target, outcome, error_code, client_type, app_version ORDER BY events DESC LIMIT ${lim} FORMAT JSON`,
    desktopOnboarding: `SELECT blob7 AS stage, blob8 AS target, blob9 AS outcome, blob10 AS error_code,
      blob6 AS app_version, SUM(_sample_interval) AS events, ${uniq} AS unique_actors,
      ${q(0.5, "p50_ms")}, ${q(0.9, "p90_ms")}, ${q(0.95, "p95_ms")}
      FROM ${dataset} WHERE ${where} AND blob1 = 'lifecycle' AND blob2 = 'desktop.onboarding'
      GROUP BY stage, target, outcome, error_code, app_version ORDER BY events DESC LIMIT ${lim} FORMAT JSON`,
    lifecycleEvents: `SELECT ${lifecycleColsA}, ${lifecycleColsB},
      SUM(_sample_interval) AS events, ${uniq} AS unique_actors,
      ${q(0.5, "p50_ms")}, ${q(0.9, "p90_ms")}, ${q(0.95, "p95_ms")}
      FROM ${dataset} WHERE ${where} AND blob1 = 'lifecycle' GROUP BY event_name, surface, target,
      outcome, error_code, client_type, platform, app_version ORDER BY events DESC LIMIT ${lim} FORMAT JSON`,
    featureAdoption: `SELECT blob2 AS event_name, blob8 AS feature, blob7 AS surface, blob4 AS client_type, blob6 AS app_version, SUM(_sample_interval) AS uses, ${uniq} AS unique_actors FROM ${dataset} WHERE ${where} AND blob1 = 'feature' GROUP BY event_name, feature, surface, client_type, app_version ORDER BY uses DESC LIMIT ${lim} FORMAT JSON`,
  };
  if (compare) {
    queries.versionCompare = `SELECT blob6 AS app_version, blob1 AS kind, blob2 AS name,
      blob4 AS client_type, SUM(_sample_interval) AS events, ${uniq} AS unique_actors,
      SUM(if(blob1 = 'operation' AND ${isFail}, _sample_interval, 0)) AS failures,
      SUM(if(blob1 = 'operation' AND blob9 = 'cancelled', _sample_interval, 0)) AS cancelled,
      ${q(0.5, "p50_ms")}, ${q(0.9, "p90_ms")}, ${q(0.95, "p95_ms")}, ${q(0.99, "p99_ms")},
      ${q(0.9, "worst_frame_p90_ms", "double2")}
      FROM ${dataset} WHERE ${timeWhere} AND blob6 IN ('${compare[0]}', '${compare[1]}')
      GROUP BY app_version, kind, name, client_type
      ORDER BY kind ASC, name ASC, app_version ASC LIMIT ${lim} FORMAT JSON`;
  }
  return queries;
}

function accumulateRetention(items, maxDay, sizeKey) {
  const groups = new Map();
  for (const { key, dims, startDay, days } of items) {
    const g = groups.get(key) ?? { ...dims, [sizeKey]: 0, counts: Object.fromEntries(RETENTION_OFFSETS.map((n) => [n, [0, 0]])) };
    g[sizeKey] += 1;
    for (const n of RETENTION_OFFSETS) {
      if (maxDay && diffDays(startDay, maxDay) >= n) { g.counts[n][1] += 1; if (days.has(addDays(startDay, n))) g.counts[n][0] += 1; }
    }
    groups.set(key, g);
  }
  return [...groups.values()].map(({ counts, ...rest }) => ({
    ...rest, ...Object.fromEntries(RETENTION_OFFSETS.map((n) => [`d${n}_pct`, counts[n][1] ? Number(((100 * counts[n][0]) / counts[n][1]).toFixed(1)) : null])),
  })).sort((a, b) => b[sizeKey] - a[sizeKey]);
}

function indexDailyActivity(rows) {
  const byActor = new Map(), allDays = new Set();
  for (const r of rows) {
    const day = utc8Day(r.day_utc8), actor = String(r.actor_id ?? "");
    if (!day || !actor) continue;
    allDays.add(day);
    let rec = byActor.get(actor);
    if (!rec) { rec = { firstDay: day, clientType: r.client_type || "unknown", appVersion: r.app_version || "", days: new Set() }; byActor.set(actor, rec); }
    if (day < rec.firstDay) { rec.firstDay = day; rec.clientType = r.client_type || rec.clientType; rec.appVersion = r.app_version || rec.appVersion; }
    rec.days.add(day);
  }
  return { byActor, maxDay: [...allDays].sort().at(-1) ?? "" };
}

export function computeRetentionFromDailyActivity(rows) {
  const { byActor, maxDay } = indexDailyActivity(rows);
  let wau = 0, mau = 0;
  const items = [];
  for (const rec of byActor.values()) {
    if (maxDay && [...rec.days].some((d) => diffDays(d, maxDay) < 7)) wau += 1;
    if (maxDay && [...rec.days].some((d) => diffDays(d, maxDay) < 30)) mau += 1;
    items.push({ key: `${rec.clientType}\t${rec.appVersion}`, dims: { client_type: rec.clientType, app_version: rec.appVersion }, startDay: rec.firstDay, days: rec.days });
  }
  return { latestDayUtc8: maxDay || null, wau, mau, truncated: rows.length >= DAILY_ACTIVITY_LIMIT, retention: accumulateRetention(items, maxDay, "cohort_users") };
}

export function joinD1AttributionRetention(dailyRows, attributionRows) {
  const { byActor, maxDay } = indexDailyActivity(dailyRows);
  const items = [];
  for (const a of attributionRows) {
    const ts = Date.parse(a.created_at);
    if (!Number.isFinite(ts)) continue;
    const entry = a.entry_source || "unknown", landing = a.first_landing_page || "(none)";
    items.push({ key: `${entry}\t${landing}`, dims: { entry_source: entry, first_landing_page: landing }, startDay: utc8Day(new Date(ts + 8 * 3_600_000).toISOString()), days: byActor.get(a.user_id)?.days ?? new Set() });
  }
  return accumulateRetention(items, maxDay, "signups");
}

export async function queryWaeSql(sql, { accountId = process.env.CLOUDFLARE_ACCOUNT_ID, apiToken = process.env.CLOUDFLARE_API_TOKEN, fetchImpl = fetch } = {}) {
  if (!accountId || !apiToken) throw new Error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required");
  const res = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/analytics_engine/sql`, { method: "POST", headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "text/plain" }, body: sql, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`WAE SQL error (${res.status}): ${await res.text()}`);
  const payload = await res.json();
  return Array.isArray(payload?.data) ? payload.data : [];
}

function readD1Attribution({ since, until, version = null, sqlitePath }) {
  if (!ISO_TS_RE.test(since) || !ISO_TS_RE.test(until)) throw new Error("since and until must be ISO UTC timestamps");
  if (version !== null && !VERSION_RE.test(version)) throw new Error(`invalid version filter: ${version}`);
  const verClause = version !== null ? ` AND signup_app_version = '${version}'` : "";
  const sql = `SELECT user_id, created_at, entry_source, first_landing_page FROM user_attribution WHERE created_at >= '${since}' AND created_at < '${until}'${verClause}`;
  if (sqlitePath) {
    const Sqlite = createRequire(new URL("../../src/shared/package.json", import.meta.url))("better-sqlite3");
    const sqlite = new Sqlite(sqlitePath, { readonly: true });
    try { return sqlite.prepare(sql).all(); } finally { sqlite.close(); }
  }
  const raw = execFileSync("pnpm", ["--filter", "@alook/api", "exec", "wrangler", "d1", "execute", D1_DB_NAME, "--remote", "--json", "--command", sql], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? (parsed[0]?.results ?? []) : [];
}

export function parseCliArgs(argv, now = new Date()) {
  let days = 7, since = null, until = now.toISOString(), version = null, compare = null, dataset = "alook_analytics", withD1 = false, sqlitePath = null, json = false, sqlOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") json = true;
    else if (arg === "--sql-only") sqlOnly = true;
    else if (arg === "--with-d1") withD1 = true;
    else if (arg === "--days") days = Number(argv[++i]);
    else if (arg === "--since") since = argv[++i];
    else if (arg === "--until") until = argv[++i];
    else if (arg === "--version") version = argv[++i];
    else if (arg === "--dataset") dataset = argv[++i];
    else if (arg === "--sqlite") sqlitePath = argv[++i];
    else if (arg === "--compare") compare = [argv[++i], argv[++i]];
    else throw new Error(`Unknown flag: ${arg}`);
  }
  if (since && ISO_DATE_RE.test(since)) since = `${since}T00:00:00.000Z`;
  if (until && ISO_DATE_RE.test(until)) until = nextUtcDayIso(until);
  if (!since) { if (!Number.isFinite(days) || days <= 0 || days > 90) throw new Error("days must be between 1 and 90"); since = new Date(Date.parse(until) - days * DAY_MS).toISOString(); }
  return { dataset, since, until, version, compare, withD1, sqlitePath, json, sqlOnly };
}

const formatTable = (rows) => !rows?.length ? "_No rows in window._" : [`| ${Object.keys(rows[0]).join(" | ")} |`, `| ${Object.keys(rows[0]).map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${Object.keys(rows[0]).map((c) => String(r[c] ?? "")).join(" | ")} |`)].join("\n");

export async function runWaeReport(opts, runner = queryWaeSql) {
  const q = buildWaeReportQueries(opts);
  const [
    dauByClientVersion, dailyUserActivity, interactions, operations, uiSpans,
    topOperationErrors, daemonDesktopAnomalies, upgradeRecovery, desktopOnboarding, lifecycleEvents,
    featureAdoption, versionCompare,
  ] = await Promise.all([
    runner(q.dauByClientVersion), runner(q.dailyUserActivity), runner(q.interactions),
    runner(q.operations), runner(q.uiSpans), runner(q.topOperationErrors),
    runner(q.daemonDesktopAnomalies), runner(q.upgradeRecovery), runner(q.desktopOnboarding),
    runner(q.lifecycleEvents), runner(q.featureAdoption),
    q.versionCompare ? runner(q.versionCompare) : Promise.resolve(null),
  ]);
  const maxSampleInterval = dauByClientVersion.reduce((m, r) => Math.max(m, Number(r.max_sample_interval) || 1), 1);
  const retentionSummary = computeRetentionFromDailyActivity(dailyUserActivity);
  const channelRetention = opts.withD1 || opts.sqlitePath
    ? joinD1AttributionRetention(dailyUserActivity, readD1Attribution(opts))
    : null;
  const { dataset, since, until, version, compare } = opts;
  return {
    window: { dataset, since, until, version, compare },
    maxSampleInterval, dauByClientVersion, retentionSummary, interactions, operations, uiSpans,
    topOperationErrors, daemonDesktopAnomalies, upgradeRecovery, desktopOnboarding, lifecycleEvents,
    featureAdoption,
    ...(versionCompare ? { versionCompare } : {}),
    ...(channelRetention ? { channelRetention } : {}),
  };
}

export function formatWaeReportMarkdown(r) {
  const sections = [
    ["1. DAU by Client & Version", r.dauByClientVersion],
    ["2. Cohort Retention (UTC+8)", r.retentionSummary.retention],
    ...(r.channelRetention ? [["2b. Channel & Landing Page Retention (D1 Join)", r.channelRetention]] : []),
    ["3. Key Page & CTA Interactions", r.interactions],
    ["4. Operation Latency (p50/p90/p95/p99, worstFrameMs) & Failure Rate", r.operations],
    ["4b. Top Operation Error Codes", r.topOperationErrors],
    ["4c. UI Breakdown Spans (ui.span.*, p50/p90/p95/p99 & worstFrameMs)", r.uiSpans],
    ["4d. Daemon & Desktop Anomalies (operation + lifecycle error/timeout)", r.daemonDesktopAnomalies],
    ["5. Upgrade Self-Healing", r.upgradeRecovery],
    ["5b. Desktop Onboarding Funnel", r.desktopOnboarding],
    ["5c. All Lifecycle Events", r.lifecycleEvents],
    ["6. Feature Adoption", r.featureAdoption],
    ...(r.versionCompare ? [["7. Version Release Diff", r.versionCompare]] : []),
  ];
  const ver = r.window.version ? `, v${r.window.version}` : "";
  const trunc = r.retentionSummary.truncated ? ", WARNING: daily activity hit 100k row cap" : "";
  const note =
    `_Note: Counts, p50/p90/p95/p99, and worstFrameMs (\`double2\`) are weighted by \`_sample_interval\` ` +
    `(max=${r.maxSampleInterval}); \`COUNT(DISTINCT actor_id)\` is a lower bound when \`max_sample_interval > 1\`._`;
  return [
    `# WAE Product & Ops Report (${r.window.since} .. ${r.window.until}${ver})\n\n` +
      `WAU: **${r.retentionSummary.wau}** | MAU: **${r.retentionSummary.mau}** ` +
      `(latest UTC+8 day: ${r.retentionSummary.latestDayUtc8 ?? "none"}${trunc})`,
    ...sections.map(([title, rows]) => `## ${title}\n${formatTable(rows)}`),
    note,
  ].join("\n\n");
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.sqlOnly) { console.log(JSON.stringify(buildWaeReportQueries(opts), null, 2)); return; }
  const r = await runWaeReport(opts);
  if (opts.json) { console.log(JSON.stringify(r, null, 2)); return; }
  console.log(formatWaeReportMarkdown(r));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().catch((err) => { console.error(err instanceof Error ? err.message : String(err)); process.exitCode = 1; });
