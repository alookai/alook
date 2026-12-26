#!/usr/bin/env node
/**
 * Shared bounded idempotent retry helper for external release/publish boundaries.
 * - Exports DEFAULT_RELEASE_RETRY_DELAYS_MS (~3-4 min window with request timeouts)
 *   for reuse by release-host & manifest sync scripts.
 * - CLI mode 1: bounded command retry with optional idempotent --check command and --out file.
 * - CLI mode 2: immutable per-file GitHub Release upload (zero --clobber) for desktop releases.
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"

export const DEFAULT_RELEASE_RETRY_DELAYS_MS = Object.freeze([
  3_000,
  8_000,
  15_000,
  30_000,
  45_000,
  60_000,
])

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

export function defaultSleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

export function isRetryableHttpStatus(status) {
  return status === 429 || (status >= 500 && status <= 599)
}

export async function fetchWithRetry(
  url,
  init,
  {
    fetchFn = fetch,
    retryDelaysMs = DEFAULT_RELEASE_RETRY_DELAYS_MS,
    sleepFn = defaultSleep,
    timeoutMs = 20_000,
    isRetryableStatus = isRetryableHttpStatus,
  } = {},
) {
  let lastError
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      const response = await fetchFn(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (response.ok || !isRetryableStatus(response.status) || attempt === retryDelaysMs.length) {
        return response
      }
      await response.body?.cancel().catch(() => undefined)
      lastError = new Error(`HTTP ${response.status} from ${url}`)
    } catch (error) {
      lastError = error
      if (attempt === retryDelaysMs.length) throw error
    }
    await sleepFn(retryDelaysMs[attempt])
  }
  throw lastError
}

export async function requestGitHubOidcToken({
  requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL,
  requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
  audience,
  fetchFn = fetch,
  retryDelaysMs = DEFAULT_RELEASE_RETRY_DELAYS_MS,
  sleepFn = defaultSleep,
  timeoutMs = 20_000,
  includeErrorBody = false,
} = {}) {
  if (!requestUrl || !requestToken) {
    throw new Error("Missing ACTIONS_ID_TOKEN_REQUEST_URL or ACTIONS_ID_TOKEN_REQUEST_TOKEN")
  }
  const url = new URL(requestUrl)
  url.searchParams.set("audience", audience)
  const response = await fetchWithRetry(
    url.href,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${requestToken}`,
        Accept: "application/json",
      },
    },
    { fetchFn, retryDelaysMs, sleepFn, timeoutMs },
  )
  if (!response.ok) {
    if (includeErrorBody) {
      const bodyText = await response.text().catch(() => "")
      throw new Error(`OIDC token request failed with HTTP ${response.status}: ${bodyText.slice(0, 200)}`)
    }
    throw new Error(`OIDC token request failed with HTTP ${response.status}`)
  }
  const body = await response.json()
  if (!body || typeof body.value !== "string" || !body.value.trim()) {
    throw new Error("OIDC token response did not contain a valid token value")
  }
  return body.value.trim()
}

function defaultExec(argv, options = {}) {
  return spawnSync(argv[0], argv.slice(1), {
    stdio: options.captureStdout ? ["inherit", "pipe", "inherit"] : options.stdio ?? "inherit",
    encoding: options.captureStdout || options.captureAll ? "utf8" : undefined,
    maxBuffer: 32 * 1024 * 1024,
  })
}

function defaultLog(message) {
  process.stderr.write(`${message}\n`)
}

export function parseDelaySecondsList(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error("--delays requires a comma-separated list of seconds (e.g. 3,8,15)")
  }
  const values = raw.split(",").map((part) => {
    const seconds = Number(part.trim())
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new Error(`Invalid retry delay seconds value: "${part}"`)
    }
    return Math.round(seconds * 1000)
  })
  return values
}

export async function runCommandWithRetry({
  cmd,
  checkCmd = null,
  outFile = null,
  retryDelaysMs = DEFAULT_RELEASE_RETRY_DELAYS_MS,
  execFn = defaultExec,
  sleepFn = defaultSleep,
  logFn = defaultLog,
}) {
  if (!Array.isArray(cmd) || cmd.length === 0) {
    throw new Error("Command to execute must be non-empty")
  }
  const maxAttempts = retryDelaysMs.length + 1
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (checkCmd && checkCmd.length > 0) {
      const checkResult = execFn(checkCmd, { stdio: "ignore" })
      if (checkResult?.error?.code === "ENOENT") {
        throw new Error(`Check command not found: ${checkCmd[0]}`)
      }
      if (checkResult?.status === 0) {
        logFn(`[release-retry] pre-check succeeded (${checkCmd.join(" ")}); skipping ${cmd[0]}`)
        return { ok: true, skipped: true, attempts: attempt, status: 0 }
      }
    }

    const result = execFn(cmd, { captureStdout: Boolean(outFile) })
    if (result?.error?.code === "ENOENT") {
      throw new Error(`Command not found: ${cmd[0]}`)
    }
    if (result?.status === 0) {
      if (outFile) {
        const targetPath = resolve(outFile)
        mkdirSync(dirname(targetPath), { recursive: true })
        writeFileSync(targetPath, result.stdout ?? "", "utf8")
      }
      return { ok: true, skipped: false, attempts: attempt + 1, status: 0 }
    }

    const exitLabel = result?.status !== null && result?.status !== undefined
      ? `exit ${result.status}`
      : `signal ${result?.signal ?? "unknown"}`
    if (attempt === retryDelaysMs.length) {
      logFn(`[release-retry] ${cmd[0]} failed after ${maxAttempts} attempt(s) (${exitLabel})`)
      return {
        ok: false,
        skipped: false,
        attempts: maxAttempts,
        status: typeof result?.status === "number" && result.status !== 0 ? result.status : 1,
      }
    }

    const delayMs = retryDelaysMs[attempt]
    logFn(
      `[release-retry] ${cmd[0]} attempt ${attempt + 1}/${maxAttempts} failed (${exitLabel}); retrying in ${delayMs / 1000}s...`,
    )
    await sleepFn(delayMs)
  }
  return { ok: false, skipped: false, attempts: maxAttempts, status: 1 }
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex")
}

export async function uploadImmutableReleaseAssets({
  tag,
  repo,
  files,
  retryDelaysMs = DEFAULT_RELEASE_RETRY_DELAYS_MS,
  execFn = defaultExec,
  sleepFn = defaultSleep,
  logFn = defaultLog,
  hashFileFn = sha256File,
}) {
  if (typeof tag !== "string" || tag.trim().length === 0) {
    throw new Error("--immutable-release-upload requires --tag <tag>")
  }
  if (typeof repo !== "string" || !REPO_RE.test(repo)) {
    throw new Error(`--immutable-release-upload requires valid --repo owner/name (got "${String(repo)}")`)
  }
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error("--immutable-release-upload requires at least one asset file path")
  }

  const assets = files.map((filePath) => {
    const stat = statSync(filePath)
    if (!stat.isFile()) {
      throw new Error(`Release asset is not a regular file: ${filePath}`)
    }
    return {
      filePath,
      name: basename(filePath),
      expectedDigest: `sha256:${hashFileFn(filePath)}`,
    }
  })

  const maxAttempts = retryDelaysMs.length + 1
  for (const asset of assets) {
    let uploaded = false
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (attempt > 0) {
        const inspect = execFn(["gh", "api", `repos/${repo}/releases/tags/${tag}`], {
          stdio: ["ignore", "pipe", "pipe"],
          captureAll: true,
        })
        if (inspect?.error?.code === "ENOENT") {
          throw new Error("Command not found: gh")
        }
        if (inspect?.status !== 0) {
          if (attempt === retryDelaysMs.length) {
            throw new Error(`Failed to inspect release ${tag} before retry of ${asset.name}`)
          }
          const delayMs = retryDelaysMs[attempt]
          logFn(
            `[release-retry] release inspection failed before retry ${attempt + 1}/${maxAttempts} for ${asset.name}; retrying in ${delayMs / 1000}s...`,
          )
          await sleepFn(delayMs)
          continue
        }
        const release = JSON.parse(inspect.stdout || "{}")
        const remoteAssets = Array.isArray(release.assets) ? release.assets : []
        const existing = remoteAssets.find((item) => item?.name === asset.name)
        if (existing) {
          if (existing.state === "uploaded") {
            if (existing.digest === asset.expectedDigest) {
              logFn(`[release-retry] ${asset.name} already uploaded with verified SHA-256; skipping re-upload`)
              uploaded = true
              break
            }
            throw new Error(
              `Immutable release asset digest mismatch for ${asset.name}: remote=${String(existing.digest)} local=${asset.expectedDigest}`,
            )
          }
          if (!Number.isSafeInteger(existing.id)) {
            throw new Error(`Incomplete release asset ${asset.name} has invalid id: ${String(existing.id)}`)
          }
          logFn(`[release-retry] deleting incomplete orphan asset ${asset.name} (id=${existing.id}, state=${String(existing.state)}) before retry`)
          const del = execFn(["gh", "api", "-X", "DELETE", `repos/${repo}/releases/assets/${existing.id}`], {
            stdio: ["ignore", "pipe", "pipe"],
            captureAll: true,
          })
          if (del?.status !== 0) {
            if (attempt === retryDelaysMs.length) {
              throw new Error(`Failed to delete incomplete orphan asset ${asset.name} (id=${existing.id})`)
            }
            const delayMs = retryDelaysMs[attempt]
            logFn(`[release-retry] orphan delete failed for ${asset.name}; retrying in ${delayMs / 1000}s...`)
            await sleepFn(delayMs)
            continue
          }
        }
      }

      const upload = execFn(["gh", "release", "upload", tag, asset.filePath, "--repo", repo], {
        stdio: "inherit",
      })
      if (upload?.error?.code === "ENOENT") {
        throw new Error("Command not found: gh")
      }
      if (upload?.status === 0) {
        uploaded = true
        break
      }
      if (attempt === retryDelaysMs.length) {
        throw new Error(`Failed to upload immutable release asset ${asset.name} after ${maxAttempts} attempt(s)`)
      }
      const delayMs = retryDelaysMs[attempt]
      logFn(
        `[release-retry] upload of ${asset.name} failed on attempt ${attempt + 1}/${maxAttempts}; retrying in ${delayMs / 1000}s...`,
      )
      await sleepFn(delayMs)
    }
    if (!uploaded) {
      throw new Error(`Immutable upload did not complete for ${asset.name}`)
    }
  }
  return { ok: true, uploadedCount: assets.length }
}

export function parseCliArgs(argv) {
  const separatorIndex = argv.indexOf("--")
  if (separatorIndex === -1) {
    throw new Error("Expected '--' before command or asset file list")
  }
  const optionArgs = argv.slice(0, separatorIndex)
  const tailArgs = argv.slice(separatorIndex + 1)
  if (tailArgs.length === 0) {
    throw new Error("Expected non-empty command or asset list after '--'")
  }

  let mode = "command"
  let retryDelaysMs = [...DEFAULT_RELEASE_RETRY_DELAYS_MS]
  let outFile = null
  let checkCmd = null
  let tag = ""
  let repo = process.env.GITHUB_REPOSITORY || ""

  for (let i = 0; i < optionArgs.length; i += 1) {
    const arg = optionArgs[i]
    if (arg === "--delays") {
      retryDelaysMs = parseDelaySecondsList(optionArgs[++i])
    } else if (arg === "--out") {
      outFile = optionArgs[++i] || ""
      if (!outFile) throw new Error("--out requires a file path")
    } else if (arg === "--check") {
      checkCmd = optionArgs.slice(i + 1)
      if (checkCmd.length === 0) throw new Error("--check requires a command before '--'")
      break
    } else if (arg === "--immutable-release-upload") {
      mode = "immutable-release-upload"
    } else if (arg === "--tag") {
      tag = optionArgs[++i] || ""
    } else if (arg === "--repo") {
      repo = optionArgs[++i] || ""
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }

  if (mode === "immutable-release-upload") {
    if (checkCmd || outFile) {
      throw new Error("--immutable-release-upload cannot be combined with --check or --out")
    }
    return { mode, tag, repo, retryDelaysMs, files: tailArgs }
  }
  return { mode, cmd: tailArgs, checkCmd, outFile, retryDelaysMs }
}

export async function main(argv = process.argv.slice(2)) {
  const parsed = parseCliArgs(argv)
  if (parsed.mode === "immutable-release-upload") {
    await uploadImmutableReleaseAssets(parsed)
    return 0
  }
  const result = await runCommandWithRetry(parsed)
  return result.ok ? 0 : result.status
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      console.error(`[release-retry] ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    })
}
