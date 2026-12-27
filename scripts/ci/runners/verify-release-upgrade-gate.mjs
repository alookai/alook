import { fileURLToPath } from "node:url"

export const REQUIRED_RELEASE_UPGRADE_CHECKS = [
  "Update N to N+1 dual-build gate (chromium)",
  "Update N to N+1 dual-build gate (webkit)",
  "UI Mobile WebKit Stability",
  "Desktop Rust (macos-latest)",
  "Desktop iOS (macos-latest)",
  "Desktop Rust (windows-latest)",
  "Desktop Rust (ubuntu-latest)",
  "CI Gate",
  "UI E2E Gate",
]

export const APP_RELEASE_GATE_CHECKS = [
  "App Packed Artifact",
  "Windows Tests (App)",
  "Web and Blog static export artifacts",
  "E2E Tests",
]

export const RELEASE_GATE_PROFILES = Object.freeze({
  default: REQUIRED_RELEASE_UPGRADE_CHECKS,
  app: APP_RELEASE_GATE_CHECKS,
})

export function resolveRequiredChecksForProfile(profile = "default") {
  if (!Object.hasOwn(RELEASE_GATE_PROFILES, profile)) {
    throw new Error(`Unknown release gate profile: ${profile} (expected one of: ${Object.keys(RELEASE_GATE_PROFILES).join(", ")})`)
  }
  return RELEASE_GATE_PROFILES[profile]
}

export const CI_CHECK_PREFIXES = [
  "PR Hygiene", "Change Scope", "Desktop Web Upgrade Bundles", "Web and Blog static export artifacts",
  "Static checks", "Tests & Coverage", "DB Query Check", "Windows Tests", "App Packed Artifact",
  "E2E Tests", "Desktop Android", "Blog build", "Auth Worker build", "Storybook Browser Audit",
  "UI Playwright E2E", "UI Performance Budget", ...REQUIRED_RELEASE_UPGRADE_CHECKS,
]

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const SHA_RE = /^[0-9a-f]{40}$/
const PER_PAGE = 100
const MAX_PAGES = 25
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const isCiCheck = (name) => CI_CHECK_PREFIXES.some((prefix) => name === prefix || name.startsWith(`${prefix} `))

export function selectLatestCheckRuns(checkRuns, expectedSha) {
  const latest = new Map()
  for (const run of checkRuns) {
    if (!run || typeof run.name !== "string" || !Number.isFinite(run.id)) continue
    if (run.app?.slug !== "github-actions") continue
    if (expectedSha && run.head_sha && run.head_sha !== expectedSha) continue
    const prev = latest.get(run.name)
    if (!prev || run.id > prev.id) latest.set(run.name, run)
  }
  return latest
}

export function evaluateCheckRuns(checkRuns, requiredChecks = REQUIRED_RELEASE_UPGRADE_CHECKS, expectedSha) {
  const latest = selectLatestCheckRuns(checkRuns, expectedSha)
  const checks = requiredChecks.map((name) => {
    const run = latest.get(name)
    if (!run) return { name, state: "missing", status: "missing", conclusion: null, id: null }
    const status = String(run.status || "unknown")
    const conclusion = run.conclusion ?? null
    const state = status !== "completed" ? "pending" : conclusion === "success" ? "passed" : "failed"
    return { name, state, status, conclusion, id: run.id }
  })
  const scope = latest.get("Change Scope")
  const prerequisiteFailure = scope?.status === "completed" && scope.conclusion !== "success"
    ? { name: scope.name, status: scope.status, conclusion: scope.conclusion ?? null, id: scope.id }
    : null
  const failed = checks.filter((entry) => entry.state === "failed")
  const pending = checks.filter((entry) => entry.state === "pending")
  const missing = checks.filter((entry) => entry.state === "missing")
  const activeCiChecks = [...latest.values()]
    .filter((run) => isCiCheck(run.name) && run.status !== "completed")
    .map((run) => ({ name: run.name, status: run.status, id: run.id }))
  const outcome = failed.length > 0 || prerequisiteFailure
    ? "fail"
    : missing.length === 0 && pending.length === 0
      ? "pass"
      : pending.length > 0 || activeCiChecks.length > 0
        ? "wait"
        : "missing"
  return { outcome, checks, failed, pending, missing, activeCiChecks, prerequisiteFailure }
}

export function formatDiagnostics(evaluation) {
  const lines = evaluation.checks.map((entry) => {
    const detail = entry.state === "missing" ? "missing" : `${entry.status}/${entry.conclusion ?? "none"} (id=${entry.id})`
    return `  - [${entry.state.toUpperCase()}] ${entry.name}: ${detail}`
  })
  if (evaluation.prerequisiteFailure) {
    const pre = evaluation.prerequisiteFailure
    lines.push(`  - [FAILED] ${pre.name}: ${pre.status}/${pre.conclusion ?? "none"} (id=${pre.id})`)
  }
  return lines.join("\n")
}

async function fetchJsonPage(url, { token, fetchImpl, sleep, maxHttpRetries, retryBaseDelayMs }) {
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "alook-release-upgrade-gate",
  }
  for (let attempt = 0; attempt <= maxHttpRetries; attempt += 1) {
    let response
    try {
      response = await fetchImpl(url, { headers })
    } catch (error) {
      if (attempt === maxHttpRetries) throw error instanceof Error ? error : new Error(String(error))
      await sleep(Math.min(retryBaseDelayMs * (attempt + 1), 15_000))
      continue
    }
    if (response.ok) {
      const data = await response.json()
      if (!data || !Array.isArray(data.check_runs)) throw new Error(`Invalid GitHub check-runs payload from ${url}`)
      return data
    }
    const body = await response.text().catch(() => "")
    const retryable = response.status === 429 || response.status >= 500
      || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0")
    if (!retryable || attempt === maxHttpRetries) {
      throw new Error(`GitHub Checks API HTTP ${response.status} for ${url}: ${body.slice(0, 200)}`)
    }
    const retryAfter = Number(response.headers.get("retry-after"))
    const delay = Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.min(retryAfter * 1000, 30_000)
      : Math.min(retryBaseDelayMs * (attempt + 1), 15_000)
    await sleep(delay)
  }
}

export async function fetchAllCheckRuns(opts) {
  const { repo, sha, apiBase = "https://api.github.com", token, fetchImpl = globalThis.fetch, sleep = defaultSleep, maxHttpRetries = 3, retryBaseDelayMs = 2000 } = opts
  const base = apiBase.replace(/\/$/, "")
  const allRuns = []
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const data = await fetchJsonPage(`${base}/repos/${repo}/commits/${sha}/check-runs?per_page=${PER_PAGE}&page=${page}`, { token, fetchImpl, sleep, maxHttpRetries, retryBaseDelayMs })
    allRuns.push(...data.check_runs)
    if (data.check_runs.length < PER_PAGE || (typeof data.total_count === "number" && allRuns.length >= data.total_count)) return allRuns
  }
  throw new Error(`Exceeded pagination limit (${MAX_PAGES} pages) while reading check runs for ${sha}`)
}

export async function verifyReleaseUpgradeGate({
  repo, sha, token, ref, profile = "default", requiredChecks,
  timeoutSeconds = 2400, pollIntervalSeconds = 20, graceSeconds = 90,
  apiBase = "https://api.github.com", fetchImpl = globalThis.fetch,
  now = () => Date.now(), sleep = defaultSleep, log = (line) => process.stdout.write(`${line}\n`),
  maxHttpRetries = 3, retryBaseDelayMs = 2000,
}) {
  const effectiveRequiredChecks = requiredChecks ?? resolveRequiredChecksForProfile(profile)
  if (ref && ref !== "refs/heads/main") throw new Error(`Release upgrade gate requires refs/heads/main (got ${ref})`)
  if (!REPO_RE.test(repo || "")) throw new Error(`Invalid --repo value: ${repo || "(empty)"}`)
  if (!SHA_RE.test(sha || "")) throw new Error(`Invalid --sha value: ${sha || "(empty)"}`)
  if (!token) throw new Error("GH_TOKEN or GITHUB_TOKEN is required")
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) throw new Error("timeoutSeconds must be > 0")
  if (!Number.isFinite(pollIntervalSeconds) || pollIntervalSeconds < 0) throw new Error("pollIntervalSeconds must be >= 0")
  if (!Number.isFinite(graceSeconds) || graceSeconds < 0) throw new Error("graceSeconds must be >= 0")

  const startMs = now()
  const timeoutMs = timeoutSeconds * 1000
  const pollMs = pollIntervalSeconds * 1000
  const graceMs = graceSeconds * 1000
  let missingSinceMs = null
  let attempts = 0
  while (true) {
    attempts += 1
    const checkRuns = await fetchAllCheckRuns({ repo, sha, token, apiBase, fetchImpl, sleep, maxHttpRetries, retryBaseDelayMs })
    const evaluation = evaluateCheckRuns(checkRuns, effectiveRequiredChecks, sha)
    const currentNow = now()
    if (evaluation.outcome === "pass") {
      log(`Release upgrade gate PASSED for ${repo}@${sha}:\n${formatDiagnostics(evaluation)}`)
      return { ok: true, attempts, evaluation }
    }
    if (evaluation.outcome === "fail") {
      throw new Error(`Release upgrade gate FAILED for ${repo}@${sha} (non-success required check):\n${formatDiagnostics(evaluation)}`)
    }
    if (evaluation.outcome === "missing") {
      if (missingSinceMs === null) missingSinceMs = currentNow
      if (currentNow - missingSinceMs >= graceMs) {
        throw new Error(`Release upgrade gate FAILED for ${repo}@${sha} (missing required checks after ${graceSeconds}s with no active CI):\n${formatDiagnostics(evaluation)}`)
      }
    } else {
      missingSinceMs = null
    }
    const remainingTimeoutMs = timeoutMs - (currentNow - startMs)
    if (remainingTimeoutMs <= 0) throw new Error(`Release upgrade gate TIMED OUT after ${timeoutSeconds}s for ${repo}@${sha}:\n${formatDiagnostics(evaluation)}`)
    const remainingGraceMs = missingSinceMs === null ? Infinity : Math.max(0, graceMs - (currentNow - missingSinceMs))
    log(`Waiting for release upgrade gate on ${repo}@${sha} (attempt ${attempts}, pending=${evaluation.pending.length}, missing=${evaluation.missing.length}, active_ci=${evaluation.activeCiChecks.length})...`)
    await sleep(Math.min(pollMs, remainingTimeoutMs, remainingGraceMs))
  }
}

export function parseArgs(argv, env = process.env) {
  const args = {
    repo: env.GITHUB_REPOSITORY || "",
    sha: env.GITHUB_SHA || "",
    ref: env.GITHUB_REF || "",
    token: env.GH_TOKEN || env.GITHUB_TOKEN || "",
    apiBase: env.GITHUB_API_URL || "https://api.github.com",
    profile: "default",
    timeoutSeconds: 2400,
    pollIntervalSeconds: 20,
    graceSeconds: 90,
  }
  const numericFlags = {
    "--timeout-seconds": "timeoutSeconds",
    "--poll-interval-seconds": "pollIntervalSeconds",
    "--grace-seconds": "graceSeconds",
  }
  const stringFlags = {
    "--repo": "repo",
    "--sha": "sha",
    "--api-base": "apiBase",
    "--profile": "profile",
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = argv[++index]
    if (value === undefined) throw new Error(`Missing value for ${flag}`)
    if (Object.hasOwn(stringFlags, flag)) args[stringFlags[flag]] = value
    else if (Object.hasOwn(numericFlags, flag)) args[numericFlags[flag]] = Number(value)
    else throw new Error(`Unknown flag: ${flag}`)
  }
  resolveRequiredChecksForProfile(args.profile)
  return args
}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  await verifyReleaseUpgradeGate(parseArgs(argv, env))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
