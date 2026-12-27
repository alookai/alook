import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { isAbsolute, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { isolatedRepositoryGitEnvironment } from "./repository-git.mjs"

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)))
const GIT_MAX_BUFFER = 64 * 1024 * 1024

function repositoryGit(root, args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: isolatedRepositoryGitEnvironment(),
    maxBuffer: GIT_MAX_BUFFER,
  })
}

function normalizedPath(path) {
  return path.replaceAll("\\", "/").replace(/^\.\//, "")
}

export function validateCoverageReport(report) {
  const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
  if (!record(report)) throw new Error("coverage report must be an Istanbul file map")
  for (const [path, file] of Object.entries(report)) {
    if (!record(file)) throw new Error(`invalid Istanbul file: ${path}`)
    for (const [mapName, countsName] of [["statementMap", "s"], ["fnMap", "f"], ["branchMap", "b"]]) {
      const map = file[mapName]
      const counts = file[countsName]
      if (
        !record(map)
        || !record(counts)
        || JSON.stringify(Object.keys(map).sort()) !== JSON.stringify(Object.keys(counts).sort())
      ) {
        throw new Error(`invalid Istanbul ${countsName} map: ${path}`)
      }
      for (const value of Object.values(counts)) {
        const values = countsName === "b" && Array.isArray(value) ? value : [value]
        if (
          (countsName === "b" && !Array.isArray(value))
          || values.some((count) => typeof count !== "number" || !Number.isFinite(count) || count < 0)
        ) {
          throw new Error(`invalid Istanbul ${countsName} counter: ${path}`)
        }
      }
    }
  }
  return report
}

export function parseAddedLines(diff) {
  const changed = new Map()
  let path = null
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      path = line === "+++ /dev/null" ? null : normalizedPath(line.slice(4).replace(/^b\//, ""))
      continue
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/)
    if (!path || !hunk) continue
    const start = Number(hunk[1])
    const count = hunk[2] === undefined ? 1 : Number(hunk[2])
    if (count === 0) continue
    const lines = changed.get(path) ?? new Set()
    for (let offset = 0; offset < count; offset += 1) lines.add(start + offset)
    changed.set(path, lines)
  }
  return changed
}

function reportPathForChangedFile(path, changedPaths, root) {
  const normalized = normalizedPath(path)
  const relativePath = isAbsolute(path) ? normalizedPath(relative(root, path)) : normalized
  if (changedPaths.has(relativePath)) return relativePath
  const matches = [...changedPaths].filter((candidate) => normalized.endsWith(`/${candidate}`))
  if (matches.length === 1) return matches[0]
  return null
}

function addCounter(lines, line, counter) {
  if (!Number.isInteger(line) || line < 1) return
  const entries = lines.get(line) ?? []
  entries.push(counter)
  lines.set(line, entries)
}

export function executableLineCounters(file) {
  const lines = new Map()
  for (const [id, location] of Object.entries(file.statementMap ?? {})) {
    addCounter(lines, location.start?.line, {
      kind: "statement",
      id,
      count: Number(file.s?.[id] ?? 0),
    })
  }
  for (const [id, fn] of Object.entries(file.fnMap ?? {})) {
    addCounter(lines, fn.loc?.start?.line, {
      kind: "function",
      id,
      count: Number(file.f?.[id] ?? 0),
    })
  }
  for (const [id, branch] of Object.entries(file.branchMap ?? {})) {
    branch.locations.forEach((location, arm) => {
      addCounter(lines, location.start?.line, {
        kind: "branch",
        id,
        arm,
        branchType: branch.type,
        count: Number(file.b?.[id]?.[arm] ?? 0),
      })
    })
  }
  return lines
}

export function collectChangedPatchCoverage(changedLines, report, options = {}) {
  const root = options.root ?? ROOT
  const changedPaths = new Set(changedLines.keys())
  const files = new Map()

  for (const [key, file] of Object.entries(report)) {
    const path = reportPathForChangedFile(file.path ?? key, changedPaths, root)
    if (!path) continue
    const changed = changedLines.get(path)
    const counters = executableLineCounters(file)
    const lines = files.get(path) ?? new Map()
    for (const line of changed) {
      const entries = counters.get(line)
      if (!entries) continue
      const current = lines.get(line) ?? []
      current.push(...entries)
      lines.set(line, current)
    }
    files.set(path, lines)
  }

  const fileResults = [...files]
    .map(([path, lines]) => {
      const details = [...lines]
        .sort(([left], [right]) => left - right)
        .map(([line, entries]) => ({
          line,
          covered: entries.some((entry) => entry.count > 0),
          entries,
        }))
      const missedLines = details.filter((detail) => !detail.covered).map((detail) => detail.line)
      return {
        path,
        covered: details.length - missedLines.length,
        missed: missedLines.length,
        total: details.length,
        missed_lines: missedLines,
        lines: details,
      }
    })
    .filter((file) => file.total > 0)
    .sort((left, right) => left.path.localeCompare(right.path))

  const totals = fileResults.reduce(
    (sum, file) => ({
      covered: sum.covered + file.covered,
      missed: sum.missed + file.missed,
      total: sum.total + file.total,
    }),
    { covered: 0, missed: 0, total: 0 },
  )

  return {
    covered_lines: totals.covered,
    missed_lines: totals.missed,
    total_lines: totals.total,
    percent: totals.total === 0 ? 100 : (totals.covered / totals.total) * 100,
    files: fileResults,
  }
}

function untrackedAddedLinesDiff(root) {
  const paths = repositoryGit(root, ["ls-files", "--others", "--exclude-standard", "-z"])
  return paths
    .split("\0")
    .filter(Boolean)
    .map((path) => {
      const lineCount = readFileSync(resolve(root, path), "utf8").split("\n").length
      return [
        "--- /dev/null",
        `+++ b/${normalizedPath(path)}`,
        `@@ -0,0 +1,${lineCount} @@`,
      ].join("\n")
    })
    .join("\n")
}

export function parseArgs(argv) {
  const args = {}
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (!flag.startsWith("--") || index + 1 >= argv.length) {
      throw new Error(`invalid or incomplete CLI option: ${flag}`)
    }
    const key = flag.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
    args[key] = argv[++index]
  }
  return args
}

export function parseMinPct(value) {
  if (value === undefined) return null
  if (typeof value !== "number" && (typeof value !== "string" || value.trim() === "")) {
    throw new Error(`--min-pct must be a finite number between 0 and 100 (got ${value})`)
  }
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
    throw new Error(`--min-pct must be a finite number between 0 and 100 (got ${value})`)
  }
  return parsed
}

export function evaluatePatchCoverageGate(result, minPct) {
  if (minPct === null) return { passed: true, enforced: false, min_pct: null }
  if (result.total_lines === 0) return { passed: true, enforced: true, min_pct: minPct }
  const [whole, frac = ""] = minPct.toFixed(12).replace(/\.?0+$/, "").split(".")
  const scale = 10n ** BigInt(frac.length)
  const scaledMin = BigInt(`${whole}${frac}`)
  const passed = BigInt(result.covered_lines) * 100n * scale >= scaledMin * BigInt(result.total_lines)
  return { passed, enforced: true, min_pct: minPct }
}

function formatPctForGate(result, gate) {
  const fixed2 = result.percent.toFixed(2)
  if (!gate.passed && gate.min_pct !== null && fixed2 === gate.min_pct.toFixed(2)) {
    return result.percent.toFixed(4)
  }
  return fixed2
}

export function formatPatchCoverageSummary(result, gate) {
  const pct = formatPctForGate(result, gate)
  const threshold = gate.enforced ? `>= ${gate.min_pct}%` : "informational"
  const status = gate.passed ? "PASS" : "FAIL"
  const lines = [
    "## Changed patch coverage",
    "",
    `- **Status**: ${status} (${result.covered_lines}/${result.total_lines} lines, `
      + `${pct}%, threshold: ${threshold})`,
  ]
  if (result.total_lines === 0) {
    lines.push("- No executable changed lines in covered scope.")
  } else {
    for (const file of result.files.filter((entry) => entry.missed > 0)) {
      lines.push(`- \`${file.path}\`: missed lines ${file.missed_lines.join(", ")}`)
    }
  }
  return `${lines.join("\n")}\n\n`
}

export function readDiff(root, base, head = "WORKTREE") {
  const baseArgs = [
    "-c",
    "core.quotepath=false",
    "diff",
    "--unified=0",
    "--no-color",
    "--no-ext-diff",
  ]
  const diffArgs =
    head === "WORKTREE" ? [...baseArgs, base, "--"] : [...baseArgs, `${base}...${head}`, "--"]
  const trackedDiff = repositoryGit(root, diffArgs)
  return [
    trackedDiff,
    head === "WORKTREE" ? untrackedAddedLinesDiff(root) : "",
  ]
    .filter(Boolean)
    .join("\n")
}

export function runCli(argv) {
  const args = parseArgs(argv)
  if (!args.base || !args.report) throw new Error("--base and --report are required")
  const minPct = parseMinPct(args.minPct)
  const root = resolve(args.root ?? ROOT)
  const head = args.head ?? "WORKTREE"
  const diff = readDiff(root, args.base, head)
  const report = validateCoverageReport(JSON.parse(readFileSync(resolve(args.report), "utf8")))
  const result = collectChangedPatchCoverage(parseAddedLines(diff), report, { root })
  const gate = evaluatePatchCoverageGate(result, minPct)
  const payload = { ...result, min_pct: gate.min_pct, passed: gate.passed }
  const output = `${JSON.stringify(payload, null, 2)}\n`
  if (args.output) writeFileSync(resolve(args.output), output)
  if (args.summary) appendFileSync(resolve(args.summary), formatPatchCoverageSummary(result, gate))
  const summaryLine =
    `Changed patch coverage: ${result.covered_lines}/${result.total_lines} lines `
    + `(${result.percent.toFixed(6)}%); ${result.missed_lines} missed.\n`
  process.stdout.write(summaryLine)
  for (const file of result.files.filter((entry) => entry.missed > 0)) {
    process.stdout.write(`${file.path}: ${file.missed_lines.join(", ")}\n`)
  }
  if (!gate.passed) {
    throw new Error(
      `Changed patch coverage ${formatPctForGate(result, gate)}% `
        + `(${result.covered_lines}/${result.total_lines} lines) is below required ${minPct}%`,
    )
  }
  return payload
}

export function runIfMain(metaUrl, argvPath = process.argv[1], argv = process.argv.slice(2)) {
  if (argvPath === fileURLToPath(metaUrl)) runCli(argv)
}

runIfMain(import.meta.url)
