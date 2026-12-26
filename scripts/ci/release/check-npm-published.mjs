#!/usr/bin/env node
/**
 * Fail-closed npm registry publication pre-check for release workflows.
 * - Exits 0 and sets `<output-key>=true` when `<pkg>@<version>` is already published
 *   (or when `--allow-unregistered-on-push` is set during `push` and `<pkg>` is E404).
 * - Exits 0 and sets `<output-key>=false` ONLY on verified npm E404 / 404 Not Found.
 * - Exits 1 on any 5xx, 429, network, auth, spawn, or malformed-input error.
 */
import { spawnSync } from "node:child_process"
import { appendFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

const PACKAGE_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i
const VERSION_RE = /^[0-9][0-9A-Za-z._+-]*$/
const OUTPUT_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const NPM_NOT_FOUND_RE = /\bE404\b|404\s+Not\s+Found/i

export function isNpmNotFoundOutput(output) {
  return NPM_NOT_FOUND_RE.test(String(output ?? ""))
}

function defaultExec(cmd, args) {
  return spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 60_000 })
}

export function queryNpmVersion(spec, execFn = defaultExec) {
  const result = execFn("npm", ["view", spec, "version"])
  if (result?.error) {
    throw new Error(`Failed to execute npm view ${spec}: ${result.error.message}`)
  }
  if (result?.signal) {
    throw new Error(`npm view ${spec} terminated by signal ${result.signal}`)
  }
  const stdout = String(result?.stdout ?? "").trim()
  const stderr = String(result?.stderr ?? "").trim()
  const combined = [stdout, stderr].filter(Boolean).join("\n")
  if (result?.status === 0) {
    if (!stdout) {
      throw new Error(`Unexpected empty stdout from npm view ${spec}`)
    }
    return { found: true, version: stdout, output: combined }
  }
  if (isNpmNotFoundOutput(combined)) {
    return { found: false, output: combined }
  }
  const detail = combined.slice(0, 400) || "(no output)"
  throw new Error(`Failed to query npm registry for ${spec} (exit ${String(result?.status)}): ${detail}`)
}

export function checkNpmPublished({ pkg, version, allowUnregistered = false, execFn = defaultExec }) {
  if (typeof pkg !== "string" || !PACKAGE_RE.test(pkg)) {
    throw new Error(`Invalid npm package name: ${String(pkg ?? "")}`)
  }
  if (typeof version !== "string" || !VERSION_RE.test(version)) {
    throw new Error(`Invalid npm package version: ${String(version ?? "")}`)
  }
  const exact = queryNpmVersion(`${pkg}@${version}`, execFn)
  if (exact.found) {
    return {
      skip: true,
      reason: "already-published",
      message: `${pkg}@${version} already on npm — skipping`,
    }
  }
  if (allowUnregistered) {
    const base = queryNpmVersion(pkg, execFn)
    if (!base.found) {
      return {
        skip: true,
        reason: "unregistered",
        message: `${pkg} is not registered on npm yet (E404); skipping push publish`,
      }
    }
  }
  return {
    skip: false,
    reason: "unpublished",
    message: `${pkg}@${version} is not yet published on npm`,
  }
}

export function parseCliArgs(argv) {
  const parsed = {
    pkg: "",
    version: "",
    outputKey: "skip",
    allowUnregisteredOnPush: false,
    githubOutput: undefined,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    if (flag === "--allow-unregistered-on-push") {
      parsed.allowUnregisteredOnPush = true
      continue
    }
    const value = argv[++i]
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`)
    }
    if (flag === "--package") parsed.pkg = value
    else if (flag === "--version") parsed.version = value
    else if (flag === "--output-key") parsed.outputKey = value
    else if (flag === "--github-output") parsed.githubOutput = value
    else throw new Error(`Unknown flag: ${flag}`)
  }
  if (!parsed.pkg) throw new Error("--package is required")
  if (!parsed.version) throw new Error("--version is required")
  if (!OUTPUT_KEY_RE.test(parsed.outputKey)) {
    throw new Error(`Invalid --output-key: ${parsed.outputKey}`)
  }
  return parsed
}

export function runCli(
  argv = process.argv.slice(2),
  env = process.env,
  { execFn = defaultExec, stdout = process.stdout, appendFile = appendFileSync } = {},
) {
  const args = parseCliArgs(argv)
  const allowUnregistered = args.allowUnregisteredOnPush && env.GITHUB_EVENT_NAME === "push"
  const result = checkNpmPublished({
    pkg: args.pkg,
    version: args.version,
    allowUnregistered,
    execFn,
  })
  const line = `${args.outputKey}=${result.skip}\n`
  const outputPath = args.githubOutput ?? env.GITHUB_OUTPUT
  if (outputPath) {
    appendFile(outputPath, line, "utf8")
  } else {
    stdout.write(line)
  }
  if (result.skip) {
    stdout.write(`::notice::${result.message}\n`)
  }
  return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    runCli()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`::error::${message}\n`)
    process.exit(1)
  }
}
