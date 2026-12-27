import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  APP_RELEASE_GATE_CHECKS,
  RELEASE_GATE_PROFILES,
  REQUIRED_RELEASE_UPGRADE_CHECKS,
  evaluateCheckRuns,
  parseArgs,
  resolveRequiredChecksForProfile,
  selectLatestCheckRuns,
  verifyReleaseUpgradeGate,
} from "./verify-release-upgrade-gate.mjs"

const REPO = "alookai/alook"
const SHA = "3f75c8cf1301498aaa13d33c09c24cd718355678"
const TOKEN = "test-token"
const scriptPath = fileURLToPath(new URL("./verify-release-upgrade-gate.mjs", import.meta.url))

type CheckRunFixture = {
  id: number
  name: string
  status: string
  conclusion: string | null
  head_sha?: string
  app?: { slug?: string | null } | null
}

function ghRun(run: CheckRunFixture): CheckRunFixture {
  return { app: { slug: "github-actions" }, head_sha: SHA, ...run }
}

function makeAllPassingRuns(baseId = 100): CheckRunFixture[] {
  return REQUIRED_RELEASE_UPGRADE_CHECKS.map((name, index) => ghRun({
    id: baseId + index,
    name,
    status: "completed",
    conclusion: "success",
  }))
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

function createClockHarness() {
  let currentMs = 0
  const sleeps: number[] = []
  const logs: string[] = []
  return {
    now: () => currentMs,
    sleep: async (ms: number) => {
      sleeps.push(ms)
      currentMs += ms
    },
    log: (line: string) => {
      logs.push(line)
    },
    sleeps,
    logs,
    elapsedMs: () => currentMs,
  }
}

describe("verify-release-upgrade-gate", () => {
  it("passes immediately when every required check completed with success", async () => {
    const harness = createClockHarness()
    const result = await verifyReleaseUpgradeGate({
      repo: REPO,
      sha: SHA,
      token: TOKEN,
      fetchImpl: async () => jsonResponse({ total_count: REQUIRED_RELEASE_UPGRADE_CHECKS.length, check_runs: makeAllPassingRuns() }),
      ...harness,
    })

    expect(result.ok).toBe(true)
    expect(result.attempts).toBe(1)
    expect(harness.sleeps).toEqual([])
    expect(harness.logs.join("\n")).toContain("Release upgrade gate PASSED")
  })

  it("fails closed when only one update-gate shard passed or only the legacy unsharded check name exists", () => {
    const missingWebkit = makeAllPassingRuns().filter((run) => run.name !== "Update N to N+1 dual-build gate (webkit)")
    const missingWebkitResult = evaluateCheckRuns(missingWebkit, REQUIRED_RELEASE_UPGRADE_CHECKS, SHA)
    expect(missingWebkitResult.outcome).toBe("missing")
    expect(missingWebkitResult.missing.map((item) => item.name)).toEqual(["Update N to N+1 dual-build gate (webkit)"])

    const missingChromium = makeAllPassingRuns().filter((run) => run.name !== "Update N to N+1 dual-build gate (chromium)")
    const missingChromiumResult = evaluateCheckRuns(missingChromium, REQUIRED_RELEASE_UPGRADE_CHECKS, SHA)
    expect(missingChromiumResult.outcome).toBe("missing")
    expect(missingChromiumResult.missing.map((item) => item.name)).toEqual(["Update N to N+1 dual-build gate (chromium)"])

    const legacyUnsharded = [
      ...makeAllPassingRuns().filter((run) => !run.name.startsWith("Update N to N+1 dual-build gate (")),
      ghRun({ id: 900, name: "Update N to N+1 dual-build gate", status: "completed", conclusion: "success" }),
    ]
    const legacyResult = evaluateCheckRuns(legacyUnsharded, REQUIRED_RELEASE_UPGRADE_CHECKS, SHA)
    expect(legacyResult.outcome).toBe("missing")
    expect(legacyResult.missing.map((item) => item.name)).toEqual([
      "Update N to N+1 dual-build gate (chromium)",
      "Update N to N+1 dual-build gate (webkit)",
    ])

    const legacyCombinedApple = [
      ...makeAllPassingRuns().filter(
        (run) => run.name !== "Desktop Rust (macos-latest)" && run.name !== "Desktop iOS (macos-latest)",
      ),
      ghRun({ id: 901, name: "Desktop Rust & iOS (macos-latest)", status: "completed", conclusion: "success" }),
    ]
    const legacyAppleResult = evaluateCheckRuns(legacyCombinedApple, REQUIRED_RELEASE_UPGRADE_CHECKS, SHA)
    expect(legacyAppleResult.outcome).toBe("missing")
    expect(legacyAppleResult.missing.map((item) => item.name)).toEqual([
      "Desktop Rust (macos-latest)",
      "Desktop iOS (macos-latest)",
    ])
  })

  it("fails closed immediately when any required check is skipped", async () => {
    for (const skippedName of REQUIRED_RELEASE_UPGRADE_CHECKS) {
      const harness = createClockHarness()
      const runs = makeAllPassingRuns().map((run) =>
        run.name === skippedName ? { ...run, conclusion: "skipped" } : run,
      )
      await expect(verifyReleaseUpgradeGate({
        repo: REPO,
        sha: SHA,
        token: TOKEN,
        fetchImpl: async () => jsonResponse({ total_count: runs.length, check_runs: runs }),
        ...harness,
      })).rejects.toThrow(`[FAILED] ${skippedName}: completed/skipped`)
      expect(harness.sleeps, skippedName).toEqual([])
    }
  })

  it("fails fast immediately on failure, cancelled, timed_out, neutral, or action_required without polling", async () => {
    for (const conclusion of ["failure", "cancelled", "timed_out", "neutral", "action_required", "stale", null]) {
      const harness = createClockHarness()
      const runs = makeAllPassingRuns().map((run) =>
        run.name === "Update N to N+1 dual-build gate (chromium)" ? { ...run, conclusion } : run,
      )
      await expect(verifyReleaseUpgradeGate({
        repo: REPO,
        sha: SHA,
        token: TOKEN,
        timeoutSeconds: 2400,
        fetchImpl: async () => jsonResponse({ total_count: runs.length, check_runs: runs }),
        ...harness,
      })).rejects.toThrow("non-success required check")
      expect(harness.sleeps, String(conclusion)).toEqual([])
      expect(harness.elapsedMs(), String(conclusion)).toBe(0)
    }
  })

  it("fails fast immediately when Change Scope completes with failure", async () => {
    const harness = createClockHarness()
    const runs = [
      ghRun({ id: 1, name: "Change Scope", status: "completed", conclusion: "failure" }),
    ]
    await expect(verifyReleaseUpgradeGate({
      repo: REPO,
      sha: SHA,
      token: TOKEN,
      fetchImpl: async () => jsonResponse({ total_count: runs.length, check_runs: runs }),
      ...harness,
    })).rejects.toThrow("[FAILED] Change Scope: completed/failure")
    expect(harness.sleeps).toEqual([])
  })

  it("fails closed after grace period when required checks are missing and no CI check is active", async () => {
    const harness = createClockHarness()
    const runs: CheckRunFixture[] = [
      ghRun({ id: 10, name: "Tag & Release", status: "in_progress", conclusion: null }),
      ghRun({ id: 11, name: "Verify release upgrade gate", status: "in_progress", conclusion: null }),
      ghRun({ id: 12, name: "build-windows", status: "in_progress", conclusion: null }),
    ]
    await expect(verifyReleaseUpgradeGate({
      repo: REPO,
      sha: SHA,
      token: TOKEN,
      graceSeconds: 60,
      pollIntervalSeconds: 20,
      timeoutSeconds: 2400,
      fetchImpl: async () => jsonResponse({ total_count: runs.length, check_runs: runs }),
      ...harness,
    })).rejects.toThrow("missing required checks after 60s")
    expect(harness.elapsedMs()).toBe(60_000)
    expect(harness.sleeps).toEqual([20_000, 20_000, 20_000])
  })

  it("polls while required or upstream CI checks are running and passes once all turn success", async () => {
    const harness = createClockHarness()
    const snapshots: CheckRunFixture[][] = [
      [ghRun({ id: 1, name: "Change Scope", status: "in_progress", conclusion: null })],
      [
        ghRun({ id: 1, name: "Change Scope", status: "completed", conclusion: "success" }),
        ghRun({ id: 2, name: "Desktop Web Upgrade Bundles", status: "in_progress", conclusion: null }),
        ghRun({ id: 3, name: "Update N to N+1 dual-build gate (chromium)", status: "queued", conclusion: null }),
        ghRun({ id: 4, name: "Update N to N+1 dual-build gate (webkit)", status: "queued", conclusion: null }),
      ],
      [
        ghRun({ id: 1, name: "Change Scope", status: "completed", conclusion: "success" }),
        ghRun({ id: 2, name: "Desktop Web Upgrade Bundles", status: "completed", conclusion: "success" }),
        ...makeAllPassingRuns(10).filter((run) => run.name !== "UI E2E Gate"),
      ],
      [
        ghRun({ id: 1, name: "Change Scope", status: "completed", conclusion: "success" }),
        ...makeAllPassingRuns(10),
      ],
    ]
    let callIndex = 0
    const result = await verifyReleaseUpgradeGate({
      repo: REPO,
      sha: SHA,
      token: TOKEN,
      graceSeconds: 60,
      pollIntervalSeconds: 20,
      timeoutSeconds: 600,
      fetchImpl: async () => {
        const current = snapshots[Math.min(callIndex, snapshots.length - 1)]
        callIndex += 1
        return jsonResponse({ total_count: current.length, check_runs: current })
      },
      ...harness,
    })

    expect(result.ok).toBe(true)
    expect(result.attempts).toBe(4)
    expect(harness.sleeps).toEqual([20_000, 20_000, 20_000])
  })

  it("survives a brief scheduling gap after long CI execution using consecutive quiet grace", async () => {
    const harness = createClockHarness()
    let poll = 0
    const result = await verifyReleaseUpgradeGate({
      repo: REPO,
      sha: SHA,
      token: TOKEN,
      graceSeconds: 60,
      pollIntervalSeconds: 20,
      timeoutSeconds: 1200,
      fetchImpl: async () => {
        poll += 1
        if (poll <= 5) {
          return jsonResponse({
            total_count: 1,
            check_runs: [ghRun({ id: 1, name: "Update N to N+1 dual-build gate (webkit)", status: "in_progress", conclusion: null })],
          })
        }
        if (poll === 6) {
          const withoutGate = makeAllPassingRuns(10).filter((run) => run.name !== "UI E2E Gate")
          return jsonResponse({ total_count: withoutGate.length, check_runs: withoutGate })
        }
        const all = makeAllPassingRuns(10)
        return jsonResponse({ total_count: all.length, check_runs: all })
      },
      ...harness,
    })

    expect(result.ok).toBe(true)
    expect(result.attempts).toBe(7)
    expect(harness.elapsedMs()).toBe(120_000)
  })

  it("respects the latest check run attempt by highest numeric id in both directions", () => {
    const olderFailureNewerSuccess = [
      ...makeAllPassingRuns(200),
      ghRun({ id: 50, name: "Update N to N+1 dual-build gate (chromium)", status: "completed", conclusion: "failure" }),
    ]
    expect(evaluateCheckRuns(olderFailureNewerSuccess, REQUIRED_RELEASE_UPGRADE_CHECKS, SHA).outcome).toBe("pass")
    expect(selectLatestCheckRuns(olderFailureNewerSuccess, SHA).get("Update N to N+1 dual-build gate (chromium)")?.id).toBe(200)

    const olderSuccessNewerFailure = [
      ...makeAllPassingRuns(200),
      ghRun({ id: 999, name: "Desktop Rust (windows-latest)", status: "completed", conclusion: "failure" }),
    ]
    const failedEval = evaluateCheckRuns(olderSuccessNewerFailure, REQUIRED_RELEASE_UPGRADE_CHECKS, SHA)
    expect(failedEval.outcome).toBe("fail")
    expect(failedEval.failed).toEqual([
      expect.objectContaining({ name: "Desktop Rust (windows-latest)", id: 999, conclusion: "failure" }),
    ])

    const olderSuccessNewerInProgress = [
      ...makeAllPassingRuns(200),
      ghRun({ id: 999, name: "UI Mobile WebKit Stability", status: "in_progress", conclusion: null }),
    ]
    expect(evaluateCheckRuns(olderSuccessNewerInProgress, REQUIRED_RELEASE_UPGRADE_CHECKS, SHA).outcome).toBe("wait")
  })

  it("ignores non-github-actions third-party check runs and mismatched head_sha (anti-spoofing)", async () => {
    const spoofedPassing = REQUIRED_RELEASE_UPGRADE_CHECKS.map((name, index) => ({
      id: 9000 + index,
      name,
      status: "completed",
      conclusion: "success",
      head_sha: SHA,
      app: { slug: index % 2 === 0 ? "third-party-app" : null },
    }))
    const spoofedActive = {
      id: 9500,
      name: "Change Scope",
      status: "in_progress",
      conclusion: null,
      head_sha: SHA,
      app: { slug: "third-party-app" },
    }
    const wrongShaRuns = makeAllPassingRuns(8000).map((run) => ({ ...run, head_sha: "0".repeat(40) }))
    const combined = [...spoofedPassing, spoofedActive, ...wrongShaRuns]

    const evaluation = evaluateCheckRuns(combined, REQUIRED_RELEASE_UPGRADE_CHECKS, SHA)
    expect(evaluation.outcome).toBe("missing")
    expect(evaluation.activeCiChecks).toEqual([])
    expect(evaluation.missing).toHaveLength(REQUIRED_RELEASE_UPGRADE_CHECKS.length)

    // Higher-id spoofed success must NOT override a real github-actions failure
    const realFailureWithSpoofedSuccess = [
      ...makeAllPassingRuns(100).map((run) =>
        run.name === "Update N to N+1 dual-build gate (webkit)" ? { ...run, conclusion: "failure" } : run,
      ),
      { id: 9999, name: "Update N to N+1 dual-build gate (webkit)", status: "completed", conclusion: "success", head_sha: SHA, app: { slug: "evil-app" } },
    ]
    const overrideEval = evaluateCheckRuns(realFailureWithSpoofedSuccess, REQUIRED_RELEASE_UPGRADE_CHECKS, SHA)
    expect(overrideEval.outcome).toBe("fail")
    expect(overrideEval.failed[0].id).toBe(101)

    const harness = createClockHarness()
    await expect(verifyReleaseUpgradeGate({
      repo: REPO,
      sha: SHA,
      token: TOKEN,
      graceSeconds: 20,
      pollIntervalSeconds: 20,
      fetchImpl: async () => jsonResponse({ total_count: combined.length, check_runs: combined }),
      ...harness,
    })).rejects.toThrow("missing required checks after 20s")
  })

  it("paginates across >100 check runs to find required checks on page 2", async () => {
    const harness = createClockHarness()
    const fillerPage1: CheckRunFixture[] = Array.from({ length: 100 }, (_, index) => ghRun({
      id: 1000 + index,
      name: `UI Playwright E2E (${index + 1}/100)`,
      status: "completed",
      conclusion: "success",
    }))
    const page2Runs = makeAllPassingRuns(2000)
    const requestedUrls: string[] = []

    const result = await verifyReleaseUpgradeGate({
      repo: REPO,
      sha: SHA,
      token: TOKEN,
      fetchImpl: async (url) => {
        requestedUrls.push(String(url))
        if (new URL(String(url)).searchParams.get("page") === "1") {
          return jsonResponse({ total_count: 107, check_runs: fillerPage1 })
        }
        return jsonResponse({ total_count: 107, check_runs: page2Runs })
      },
      ...harness,
    })

    expect(result.ok).toBe(true)
    expect(requestedUrls).toEqual([
      `https://api.github.com/repos/${REPO}/commits/${SHA}/check-runs?per_page=100&page=1`,
      `https://api.github.com/repos/${REPO}/commits/${SHA}/check-runs?per_page=100&page=2`,
    ])
  })

  it("retries transient 503/429 errors briefly and fails closed on persistent HTTP errors or timeout", async () => {
    const retryHarness = createClockHarness()
    let calls = 0
    const recovered = await verifyReleaseUpgradeGate({
      repo: REPO,
      sha: SHA,
      token: TOKEN,
      retryBaseDelayMs: 500,
      fetchImpl: async () => {
        calls += 1
        if (calls === 1) return jsonResponse({ message: "rate limited" }, 429, { "retry-after": "2" })
        if (calls === 2) return jsonResponse({ message: "upstream unavailable" }, 503)
        return jsonResponse({ total_count: REQUIRED_RELEASE_UPGRADE_CHECKS.length, check_runs: makeAllPassingRuns() })
      },
      ...retryHarness,
    })
    expect(recovered.ok).toBe(true)
    expect(calls).toBe(3)
    expect(retryHarness.sleeps).toEqual([2000, 1000])

    const authErrorHarness = createClockHarness()
    await expect(verifyReleaseUpgradeGate({
      repo: REPO,
      sha: SHA,
      token: TOKEN,
      fetchImpl: async () => jsonResponse({ message: "Bad credentials" }, 401),
      ...authErrorHarness,
    })).rejects.toThrow("GitHub Checks API HTTP 401")
    expect(authErrorHarness.sleeps).toEqual([])

    const perm403Harness = createClockHarness()
    await expect(verifyReleaseUpgradeGate({
      repo: REPO,
      sha: SHA,
      token: TOKEN,
      fetchImpl: async () => jsonResponse({ message: "Resource not accessible by integration" }, 403),
      ...perm403Harness,
    })).rejects.toThrow("GitHub Checks API HTTP 403")
    expect(perm403Harness.sleeps).toEqual([])

    const rate403Harness = createClockHarness()
    let rate403Calls = 0
    const rate403Recovered = await verifyReleaseUpgradeGate({
      repo: REPO,
      sha: SHA,
      token: TOKEN,
      retryBaseDelayMs: 300,
      fetchImpl: async () => {
        rate403Calls += 1
        if (rate403Calls === 1) return jsonResponse({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0" })
        return jsonResponse({ total_count: REQUIRED_RELEASE_UPGRADE_CHECKS.length, check_runs: makeAllPassingRuns() })
      },
      ...rate403Harness,
    })
    expect(rate403Recovered.ok).toBe(true)
    expect(rate403Harness.sleeps).toEqual([300])

    const exhausted503Harness = createClockHarness()
    let calls503 = 0
    await expect(verifyReleaseUpgradeGate({
      repo: REPO,
      sha: SHA,
      token: TOKEN,
      maxHttpRetries: 2,
      retryBaseDelayMs: 100,
      fetchImpl: async () => {
        calls503 += 1
        return jsonResponse({ message: "Service unavailable" }, 503)
      },
      ...exhausted503Harness,
    })).rejects.toThrow("GitHub Checks API HTTP 503")
    expect(calls503).toBe(3)
    expect(exhausted503Harness.sleeps).toEqual([100, 200])

    const timeoutHarness = createClockHarness()
    await expect(verifyReleaseUpgradeGate({
      repo: REPO,
      sha: SHA,
      token: TOKEN,
      timeoutSeconds: 40,
      pollIntervalSeconds: 20,
      fetchImpl: async () => jsonResponse({
        total_count: 1,
        check_runs: [ghRun({ id: 1, name: "Update N to N+1 dual-build gate (chromium)", status: "in_progress", conclusion: null })],
      }),
      ...timeoutHarness,
    })).rejects.toThrow("TIMED OUT after 40s")
    expect(timeoutHarness.elapsedMs()).toBe(40_000)
  })

  it("fails closed on missing token, invalid SHA, or invalid CLI flags", async () => {
    await expect(verifyReleaseUpgradeGate({ repo: REPO, sha: SHA, token: "" })).rejects.toThrow("GH_TOKEN or GITHUB_TOKEN is required")
    await expect(verifyReleaseUpgradeGate({ repo: REPO, sha: "not-a-sha", token: TOKEN })).rejects.toThrow("Invalid --sha")
    expect(() => parseArgs(["--unknown", "1"])).toThrow("Unknown flag")

    const cli = spawnSync(process.execPath, [scriptPath, "--repo", REPO, "--sha", SHA], {
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    })
    expect(cli.status).toBe(1)
    expect(cli.stderr).toContain("GH_TOKEN or GITHUB_TOKEN is required")

    // Fail closed when GITHUB_REF is set to any non-main ref
    await expect(verifyReleaseUpgradeGate({
      repo: REPO,
      sha: SHA,
      token: TOKEN,
      ref: "refs/heads/feature-branch",
    })).rejects.toThrow("refs/heads/main")

    const nonMainCli = spawnSync(process.execPath, [scriptPath, "--repo", REPO, "--sha", SHA], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, GH_TOKEN: TOKEN, GITHUB_REF: "refs/heads/untrusted" },
    })
    expect(nonMainCli.status).toBe(1)
    expect(nonMainCli.stderr).toContain("refs/heads/main")

    expect(() => parseArgs(["--profile", "unknown"])).toThrow("Unknown release gate profile")
    await expect(verifyReleaseUpgradeGate({
      repo: REPO,
      sha: SHA,
      token: TOKEN,
      profile: "unknown",
    })).rejects.toThrow("Unknown release gate profile")
  })

  it("supports the scoped app release gate profile without altering the default profile", async () => {
    expect(RELEASE_GATE_PROFILES.default).toEqual(REQUIRED_RELEASE_UPGRADE_CHECKS)
    expect(resolveRequiredChecksForProfile("app")).toEqual(APP_RELEASE_GATE_CHECKS)
    expect(parseArgs(["--profile", "app"]).profile).toBe("app")
    expect(parseArgs([]).profile).toBe("default")

    const appOnlyRuns = APP_RELEASE_GATE_CHECKS.map((name, index) => ghRun({
      id: 200 + index,
      name,
      status: "completed",
      conclusion: "success",
    }))
    // Unrelated Desktop Rust / iOS / CI Gate checks still in progress must not block --profile app.
    const runsWithPendingDesktop = [
      ...appOnlyRuns,
      ghRun({ id: 300, name: "Desktop iOS (macos-latest)", status: "in_progress", conclusion: null }),
      ghRun({ id: 301, name: "Desktop Rust (macos-latest)", status: "in_progress", conclusion: null }),
      ghRun({ id: 302, name: "CI Gate", status: "queued", conclusion: null }),
    ]

    const appHarness = createClockHarness()
    const appResult = await verifyReleaseUpgradeGate({
      repo: REPO,
      sha: SHA,
      token: TOKEN,
      profile: "app",
      fetchImpl: async () => jsonResponse({ total_count: runsWithPendingDesktop.length, check_runs: runsWithPendingDesktop }),
      ...appHarness,
    })
    expect(appResult.ok).toBe(true)
    expect(appResult.attempts).toBe(1)
    expect(appHarness.sleeps).toEqual([])

    // Any failing app-profile check must still fail closed immediately.
    const failedAppRuns = appOnlyRuns.map((run) =>
      run.name === "App Packed Artifact" ? { ...run, conclusion: "failure" } : run,
    )
    const failHarness = createClockHarness()
    await expect(verifyReleaseUpgradeGate({
      repo: REPO,
      sha: SHA,
      token: TOKEN,
      profile: "app",
      fetchImpl: async () => jsonResponse({ total_count: failedAppRuns.length, check_runs: failedAppRuns }),
      ...failHarness,
    })).rejects.toThrow("Release upgrade gate FAILED")
  })
})
