#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const ZERO_DEC = "'BIF','CLP','DJF','GNF','JPY','KMF','KRW','MGA','PYG','RWF','UGX','VND','VUV','XAF','XOF','XPF'";
const D1_DB_NAME = "alook-app";

const nextUtcDayIso = (d) => { const [y, m, day] = d.split("-").map(Number); return new Date(Date.UTC(y, m - 1, day + 1)).toISOString(); };

export function buildFunnelReportQueries({ since, until, version = null, limit = 25 }) {
  if (!ISO_TS_RE.test(since) || !ISO_TS_RE.test(until)) throw new Error("since and until must be ISO UTC timestamps");
  if (version !== null && !VERSION_RE.test(version)) throw new Error(`invalid version filter: ${version}`);
  const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 25)));
  const whereClause = version !== null
    ? "ua.signup_app_version = ? AND ua.created_at >= ? AND ua.created_at < ?"
    : "ua.created_at >= ? AND ua.created_at < ?";
  const params = version !== null ? [version, since, until] : [since, until];
  const cohortCte = `WITH cohort AS MATERIALIZED (
    SELECT ua.user_id, ua.entry_source, ua.client_type, ua.signup_app_version,
      COALESCE(ua.first_landing_page, '(none)') AS first_landing_page,
      COALESCE(ua.first_referrer_host, '(direct)') AS first_referrer_host,
      COALESCE(ua.utm_source, '(none)') AS utm_source, COALESCE(ua.utm_medium, '(none)') AS utm_medium, COALESCE(ua.utm_campaign, '(none)') AS utm_campaign,
      CASE WHEN ua.first_human_message_at IS NOT NULL THEN 1 ELSE 0 END AS activated,
      CASE WHEN ua.first_checkout_at IS NOT NULL THEN 1 ELSE 0 END AS began_checkout
    FROM user_attribution ua WHERE ${whereClause}
  )`;
  const baseCte = `${cohortCte}, per_user AS (
    SELECT c.*,
      CASE WHEN EXISTS (SELECT 1 FROM community_funnel_analytics_event f WHERE f.owner_user_id = c.user_id AND f.event_name = 'runtime_connected') THEN 1 ELSE 0 END AS runtime_connected,
      MAX(CASE WHEN b.purchase_type = 'initial_subscription' THEN 1 ELSE 0 END) AS paid_initial,
      COALESCE(SUM(CASE WHEN UPPER(b.currency) = 'USD' THEN b.value_minor ELSE 0 END), 0) AS usd_revenue_minor
    FROM cohort c LEFT JOIN billing_purchase_delivery b ON b.user_id = c.user_id AND b.purchase_type IS NOT NULL AND b.value_minor > 0
    GROUP BY c.user_id
  )`;
  const metricsCols = `COUNT(*) AS signups, SUM(activated) AS first_human_message,
    ROUND(100.0 * SUM(activated) / NULLIF(COUNT(*), 0), 1) AS activation_pct,
    SUM(runtime_connected) AS runtime_connected, ROUND(100.0 * SUM(runtime_connected) / NULLIF(COUNT(*), 0), 1) AS runtime_pct,
    SUM(began_checkout) AS begin_checkout, SUM(paid_initial) AS paid_initial_users,
    ROUND(100.0 * SUM(paid_initial) / NULLIF(COUNT(*), 0), 2) AS paid_pct,
    ROUND(SUM(usd_revenue_minor) / 100.0, 2) AS usd_revenue, ROUND(SUM(usd_revenue_minor) / 100.0 / NULLIF(COUNT(*), 0), 2) AS usd_rpv_signup`;
  return {
    params,
    byChannel: `${baseCte} SELECT entry_source, client_type, ${metricsCols} FROM per_user GROUP BY entry_source, client_type ORDER BY signups DESC, entry_source ASC`,
    byVersion: `${baseCte} SELECT signup_app_version AS app_version, ${metricsCols} FROM per_user GROUP BY signup_app_version ORDER BY signup_app_version DESC`,
    topLandingSources: `${baseCte} SELECT first_landing_page, first_referrer_host, utm_source, utm_medium, utm_campaign, ${metricsCols} FROM per_user GROUP BY first_landing_page, first_referrer_host, utm_source, utm_medium, utm_campaign ORDER BY signups DESC, usd_revenue DESC, first_landing_page ASC LIMIT ${safeLimit}`,
    revenueByCurrency: `${cohortCte} SELECT UPPER(b.currency) AS currency, COUNT(DISTINCT b.user_id) AS paid_users,
      COUNT(DISTINCT CASE WHEN b.purchase_type = 'initial_subscription' THEN b.user_id END) AS paid_initial_users,
      COUNT(*) AS paid_invoices, SUM(b.value_minor) AS revenue_minor,
      ROUND(SUM(b.value_minor) / CASE WHEN UPPER(b.currency) IN (${ZERO_DEC}) THEN 1.0 ELSE 100.0 END, 2) AS revenue_major
      FROM cohort c INNER JOIN billing_purchase_delivery b ON b.user_id = c.user_id AND b.purchase_type IS NOT NULL AND b.value_minor > 0 AND b.currency IS NOT NULL
      GROUP BY UPPER(b.currency) ORDER BY paid_invoices DESC, currency ASC`,
  };
}

function executeReport(options, runOne) {
  const q = buildFunnelReportQueries(options);
  return {
    window: { since: options.since, until: options.until, version: options.version ?? null },
    byChannel: runOne(q.byChannel, q.params),
    byVersion: runOne(q.byVersion, q.params),
    topLandingSources: runOne(q.topLandingSources, q.params),
    revenueByCurrency: runOne(q.revenueByCurrency, q.params),
  };
}

export const runSqliteReport = (sqlite, options) => executeReport(options, (sqlText, params) => sqlite.prepare(sqlText).all(...params));

const runRemoteD1Report = (options) => executeReport(options, (sqlText, params) => {
  let i = 0;
  const command = sqlText.replace(/\?/g, () => `'${String(params[i++]).replaceAll("'", "''")}'`);
  const raw = execFileSync("pnpm", ["--filter", "@alook/api", "exec", "wrangler", "d1", "execute", D1_DB_NAME, "--remote", "--json", "--command", command], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? (parsed[0]?.results ?? []) : [];
});

export function parseCliArgs(argv, now = new Date()) {
  let days = 7, since = null, until = now.toISOString(), version = null, sqlitePath = null, remote = false, json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--remote") remote = true;
    else if (arg === "--json") json = true;
    else if (arg === "--days") days = Number(argv[++i]);
    else if (arg === "--since") since = argv[++i];
    else if (arg === "--until") until = argv[++i];
    else if (arg === "--version") version = argv[++i];
    else if (arg === "--sqlite") sqlitePath = argv[++i];
    else throw new Error(`Unknown flag: ${arg}`);
  }
  if (since && ISO_DATE_RE.test(since)) since = `${since}T00:00:00.000Z`;
  if (until && ISO_DATE_RE.test(until)) until = nextUtcDayIso(until);
  if (!since) {
    const validDays = Number.isFinite(days) && days > 0 && days <= 365 ? days : 7;
    since = new Date(Date.parse(until) - validDays * 24 * 60 * 60 * 1000).toISOString();
  }
  return { since, until, version, sqlitePath, remote, json };
}

const formatTable = (rows) => !rows.length ? "_No rows in window._" : [
  `| ${Object.keys(rows[0]).join(" | ")} |`,
  `| ${Object.keys(rows[0]).map(() => "---").join(" | ")} |`,
  ...rows.map((r) => `| ${Object.keys(rows[0]).map((c) => String(r[c] ?? "")).join(" | ")} |`),
].join("\n");

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  let report;
  if (opts.sqlitePath) {
    const Sqlite = createRequire(new URL("../../src/shared/package.json", import.meta.url))("better-sqlite3");
    const sqlite = new Sqlite(opts.sqlitePath, { readonly: true });
    try { report = runSqliteReport(sqlite, opts); } finally { sqlite.close(); }
  } else if (opts.remote) {
    report = runRemoteD1Report(opts);
  } else {
    throw new Error("Specify --sqlite <path> or --remote (read-only D1 query)");
  }
  if (opts.json) { console.log(JSON.stringify(report, null, 2)); return; }
  console.log(`# Funnel Report (${report.window.since} .. ${report.window.until}${report.window.version ? `, v${report.window.version}` : ""})\n`);
  console.log("_Note: Paid metrics read `billing_purchase_delivery` (positive paid invoices; $0 trials/coupons excluded). Funnel tables show USD revenue only; see section 4 for all currencies._\n");
  console.log("## 1. By Channel\n" + formatTable(report.byChannel) + "\n");
  console.log("## 2. By App Version\n" + formatTable(report.byVersion) + "\n");
  console.log("## 3. Top First-Touch Landing Pages & Sources\n" + formatTable(report.topLandingSources) + "\n");
  console.log("## 4. Revenue By Currency\n" + formatTable(report.revenueByCurrency));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
