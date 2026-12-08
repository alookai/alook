import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { validateCoverageReport } from "./report-changed-patch-coverage.mjs"
import { validateExecutionPlan } from "./changed-scopes.mjs"

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)))

function normalizePath(path, root = ROOT) {
  const normalized = path.replaceAll("\\", "/")
  return (isAbsolute(normalized) ? relative(root, normalized) : normalized)
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
}

function sortedKeys(record) {
  return Object.keys(record || {}).sort()
}

function cloneFileCoverage(entry) {
  return {
    ...entry,
    statementMap: { ...entry.statementMap },
    fnMap: { ...entry.fnMap },
    branchMap: Object.fromEntries(
      Object.entries(entry.branchMap).map(([key, branch]) => [key, { ...branch, locations: [...(branch.locations || [])] }]),
    ),
    s: { ...entry.s },
    f: { ...entry.f },
    b: Object.fromEntries(
      Object.entries(entry.b).map(([key, counts]) => [key, [...counts]]),
    ),
  }
}

function locKey(loc) {
  if (!loc || typeof loc !== "object") return ""
  return `${loc.start?.line ?? ""}:${loc.start?.column ?? ""}-${loc.end?.line ?? ""}:${loc.end?.column ?? ""}`
}

function nextNumericKey(record) {
  let max = -1
  for (const key of Object.keys(record)) {
    const parsed = Number(key)
    if (Number.isInteger(parsed) && parsed > max) max = parsed
  }
  return max + 1
}

function sameKeySet(left, right) {
  const leftKeys = sortedKeys(left)
  const rightKeys = sortedKeys(right)
  if (leftKeys.length !== rightKeys.length) return false
  for (let i = 0; i < leftKeys.length; i += 1) {
    if (leftKeys[i] !== rightKeys[i]) return false
  }
  return true
}

function mergeSimpleMap(existingMap, existingCounts, incomingMap, incomingCounts, keyFn) {
  if (sameKeySet(existingMap, incomingMap)) {
    let allAligned = true
    for (const id of Object.keys(incomingMap)) {
      if (keyFn(existingMap[id]) !== keyFn(incomingMap[id])) {
        allAligned = false
        break
      }
    }
    if (allAligned) {
      for (const [id, count] of Object.entries(incomingCounts)) {
        existingCounts[id] += count
      }
      return
    }
  }
  const idBySignature = new Map()
  for (const [id, meta] of Object.entries(existingMap)) {
    const sig = keyFn(meta)
    if (!idBySignature.has(sig)) idBySignature.set(sig, id)
  }
  let nextId = nextNumericKey(existingMap)
  for (const [id, meta] of Object.entries(incomingMap)) {
    const sig = keyFn(meta)
    const targetId = idBySignature.get(sig)
    if (targetId !== undefined) {
      existingCounts[targetId] += incomingCounts[id]
    } else {
      const assigned = String(nextId++)
      existingMap[assigned] = meta
      existingCounts[assigned] = incomingCounts[id]
      idBySignature.set(sig, assigned)
    }
  }
}

function branchSignature(branch) {
  const arms = (branch.locations || []).map(locKey).join("|")
  return `${branch.type || ""}:${locKey(branch.loc)}:${arms}`
}

function mergeBranchMap(existingMap, existingCounts, incomingMap, incomingCounts) {
  if (sameKeySet(existingMap, incomingMap)) {
    let allAligned = true
    for (const id of Object.keys(incomingMap)) {
      if (
        existingCounts[id].length !== incomingCounts[id].length
        || branchSignature(existingMap[id]) !== branchSignature(incomingMap[id])
      ) {
        allAligned = false
        break
      }
    }
    if (allAligned) {
      for (const [id, armCounts] of Object.entries(incomingCounts)) {
        const targetArms = existingCounts[id]
        for (let index = 0; index < armCounts.length; index += 1) {
          targetArms[index] += armCounts[index]
        }
      }
      return
    }
  }
  const idBySignature = new Map()
  for (const [id, branch] of Object.entries(existingMap)) {
    const sig = branchSignature(branch)
    if (!idBySignature.has(sig)) idBySignature.set(sig, id)
  }
  let nextId = nextNumericKey(existingMap)
  for (const [id, branch] of Object.entries(incomingMap)) {
    const sig = branchSignature(branch)
    const armCounts = incomingCounts[id]
    const targetId = idBySignature.get(sig)
    if (targetId !== undefined && existingCounts[targetId].length === armCounts.length) {
      for (let index = 0; index < armCounts.length; index += 1) {
        existingCounts[targetId][index] += armCounts[index]
      }
    } else {
      const assigned = String(nextId++)
      existingMap[assigned] = { ...branch, locations: [...(branch.locations || [])] }
      existingCounts[assigned] = [...armCounts]
      idBySignature.set(sig, assigned)
    }
  }
}

export function sanitizeV8CoverageReport(report) {
  if (report === null || typeof report !== "object" || Array.isArray(report)) {
    return report
  }
  const sanitized = {}
  for (const [key, entry] of Object.entries(report)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry) || !entry.b || typeof entry.b !== "object") {
      sanitized[key] = entry
      continue
    }
    const nextB = {}
    for (const [branchId, armCounts] of Object.entries(entry.b)) {
      nextB[branchId] = Array.isArray(armCounts)
        ? armCounts.map((count) => (typeof count === "number" && Number.isFinite(count) && count < 0 ? 0 : count))
        : armCounts
    }
    sanitized[key] = { ...entry, b: nextB }
  }
  return validateCoverageReport(sanitized)
}

export function mergeIstanbulCoverageReports(reports, { root = ROOT } = {}) {
  if (!Array.isArray(reports) || reports.length === 0) {
    throw new Error("at least one coverage report is required to merge")
  }
  const mergedByNormalized = new Map()
  const keyByNormalized = new Map()

  for (const report of reports) {
    validateCoverageReport(report)
    for (const [key, entry] of Object.entries(report)) {
      const normalized = normalizePath(entry.path || key, root)
      const existing = mergedByNormalized.get(normalized)
      if (!existing) {
        mergedByNormalized.set(normalized, cloneFileCoverage(entry))
        keyByNormalized.set(normalized, key)
        continue
      }
      mergeSimpleMap(existing.statementMap, existing.s, entry.statementMap, entry.s, locKey)
      mergeSimpleMap(existing.fnMap, existing.f, entry.fnMap, entry.f, (fn) => locKey(fn.loc || fn.decl))
      mergeBranchMap(existing.branchMap, existing.b, entry.branchMap, entry.b)
    }
  }

  const merged = {}
  for (const normalized of [...mergedByNormalized.keys()].sort()) {
    merged[keyByNormalized.get(normalized)] = mergedByNormalized.get(normalized)
  }
  return validateCoverageReport(merged)
}

function fileIdentity(entry) {
  return JSON.stringify([entry.project, entry.file])
}

export function mergeUnitExecutionReceipts(receipts, { expectedShards, planHash }) {
  if (!Number.isInteger(expectedShards) || expectedShards < 1) {
    throw new Error(`expectedShards must be a positive integer: ${expectedShards}`)
  }
  if (!Array.isArray(receipts) || receipts.length !== expectedShards) {
    throw new Error(`expected ${expectedShards} unit shard receipt(s), found ${receipts?.length ?? 0}`)
  }

  const seenShards = new Set()
  const assignedSeen = new Set()
  const executedSeen = new Set()
  const allFiles = []
  const allExecuted = []
  const delegatedById = new Map()
  const projects = new Set()
  let expectedTotalSelected = null
  let discoveredFiles = null
  let mode = null
  let fallback = null

  const ordered = [...receipts].sort((left, right) => (left.shard?.index ?? 1) - (right.shard?.index ?? 1))
  for (const receipt of ordered) {
    if (receipt.plan_hash !== planHash) {
      throw new Error(`unit shard receipt plan_hash mismatch: ${receipt.plan_hash} !== ${planHash}`)
    }
    const shardIndex = receipt.shard?.index ?? (expectedShards === 1 ? 1 : null)
    const shardTotal = receipt.shard?.total ?? (expectedShards === 1 ? 1 : null)
    if (!Number.isInteger(shardIndex) || shardIndex < 1 || shardIndex > expectedShards || shardTotal !== expectedShards) {
      throw new Error(`invalid unit shard metadata: ${JSON.stringify(receipt.shard)}`)
    }
    if (seenShards.has(shardIndex)) {
      throw new Error(`duplicate unit shard receipt index: ${shardIndex}`)
    }
    seenShards.add(shardIndex)

    const totalSelected = receipt.total_selected_files ?? receipt.selected_files
    if (expectedTotalSelected === null) expectedTotalSelected = totalSelected
    else if (expectedTotalSelected !== totalSelected) {
      throw new Error(`inconsistent total_selected_files across shards: ${totalSelected} !== ${expectedTotalSelected}`)
    }

    if (discoveredFiles === null) discoveredFiles = receipt.discovered_files
    else if (discoveredFiles !== receipt.discovered_files) {
      throw new Error(`inconsistent discovered_files across shards: ${receipt.discovered_files} !== ${discoveredFiles}`)
    }

    mode ??= receipt.mode
    fallback ??= receipt.fallback ?? null

    for (const project of receipt.projects || []) projects.add(project)
    for (const entry of receipt.delegated_files || []) {
      delegatedById.set(fileIdentity(entry), entry)
    }

    if (!receipt.execution || typeof receipt.execution !== "object") {
      throw new Error(`missing execution payload in shard ${shardIndex}`)
    }
    if (receipt.execution.unhandled_errors > 0) {
      throw new Error(`unit shard ${shardIndex} reported ${receipt.execution.unhandled_errors} unhandled error(s)`)
    }

    const shardAssignedIds = new Set()
    for (const entry of receipt.files || []) {
      const id = fileIdentity(entry)
      if (assignedSeen.has(id)) {
        throw new Error(`duplicate assigned unit file across shards: ${entry.project} ${entry.file}`)
      }
      assignedSeen.add(id)
      shardAssignedIds.add(id)
      allFiles.push(entry)
    }

    for (const entry of receipt.execution.files || []) {
      if (!entry.ok) {
        throw new Error(`unit test file failed in shard ${shardIndex}: ${entry.project} ${entry.file}`)
      }
      const id = fileIdentity(entry)
      if (!shardAssignedIds.has(id)) {
        throw new Error(`unexpected executed file in shard ${shardIndex}: ${entry.project} ${entry.file}`)
      }
      if (executedSeen.has(id)) {
        throw new Error(`duplicate executed unit file across shards: ${entry.project} ${entry.file}`)
      }
      executedSeen.add(id)
      allExecuted.push(entry)
    }

    if (shardAssignedIds.size !== (receipt.execution.files || []).length) {
      throw new Error(`shard ${shardIndex} executed ${(receipt.execution.files || []).length}/${shardAssignedIds.size} assigned files`)
    }
  }

  for (let index = 1; index <= expectedShards; index += 1) {
    if (!seenShards.has(index)) throw new Error(`missing unit shard receipt ${index}/${expectedShards}`)
  }

  if (allFiles.length !== expectedTotalSelected) {
    throw new Error(`merged unit files (${allFiles.length}) do not match total_selected_files (${expectedTotalSelected})`)
  }
  if (executedSeen.size !== assignedSeen.size) {
    throw new Error(`merged executed files (${executedSeen.size}) do not match assigned files (${assignedSeen.size})`)
  }

  const sortById = (left, right) => fileIdentity(left).localeCompare(fileIdentity(right))
  return {
    plan_hash: planHash,
    mode,
    fallback,
    cache: "bypassed",
    shards: expectedShards,
    discovered_files: discoveredFiles,
    delegated_files: [...delegatedById.values()].sort(sortById),
    selected_files: allFiles.length,
    projects: [...projects].sort(),
    files: allFiles.sort(sortById),
    execution: {
      unhandled_errors: 0,
      files: allExecuted.sort(sortById),
    },
  }
}

function collectFilesRecursive(dir, predicate, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = resolve(dir, entry.name)
    if (entry.isDirectory()) collectFilesRecursive(fullPath, predicate, out)
    else if (predicate(fullPath, entry.name)) out.push(fullPath)
  }
  return out.sort()
}

const UNIT_SHARD_ARTIFACT_RE = /^unit-shard-(\d+)-(\d+)-(\d+)$/

export function selectUnitShardDirectories(shardsDir, { expectedShards, runId = null, maxAttempt = null } = {}) {
  const rootDir = resolve(shardsDir)
  if (!existsSync(rootDir)) return []
  if (runId !== null && !/^\d+$/.test(String(runId))) {
    throw new Error(`runId must be a numeric string: ${runId}`)
  }
  if (maxAttempt !== null && (!Number.isInteger(maxAttempt) || maxAttempt < 1)) {
    throw new Error(`maxAttempt must be a positive integer: ${maxAttempt}`)
  }

  const entries = readdirSync(rootDir, { withFileTypes: true })
  const versioned = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const match = UNIT_SHARD_ARTIFACT_RE.exec(entry.name)
    if (!match) continue
    versioned.push({
      dirRunId: match[1],
      attempt: Number(match[2]),
      shard: Number(match[3]),
      fullPath: resolve(rootDir, entry.name),
    })
  }

  // `actions/download-artifact` flattens a single matching artifact directly
  // into `rootDir` (even with `merge-multiple: false`), so 1-shard runs on
  // attempt 1 have no `unit-shard-<run>-<attempt>-<shard>` subdirectory.
  if (versioned.length === 0 && (runId === null || expectedShards === 1)) {
    return [rootDir]
  }

  const selectedByShard = new Map()
  for (const candidate of versioned) {
    if (runId !== null && candidate.dirRunId !== String(runId)) continue
    if (candidate.attempt < 1) continue
    if (maxAttempt !== null && candidate.attempt > maxAttempt) continue
    if (Number.isInteger(expectedShards) && (candidate.shard < 1 || candidate.shard > expectedShards)) {
      throw new Error(`unexpected unit shard artifact directory: ${basename(candidate.fullPath)}`)
    }
    const existing = selectedByShard.get(candidate.shard)
    if (!existing || candidate.attempt > existing.attempt) {
      selectedByShard.set(candidate.shard, candidate)
    }
  }

  return [...selectedByShard.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([, entry]) => entry.fullPath)
}

export function mergeUnitShardDirectory({
  shardsDir,
  expectedShards,
  plan,
  outputReceipt,
  outputCoverage,
  outputBlobsDir = null,
  runId = null,
  maxAttempt = null,
  skipCoverage = false,
  root = ROOT,
}) {
  validateExecutionPlan(plan)
  const selectedDirs = selectUnitShardDirectories(shardsDir, { expectedShards, runId, maxAttempt })
  const receiptPaths = selectedDirs.flatMap((dir) => collectFilesRecursive(
    dir,
    (_full, name) => /^unit-execution(?:-shard-\d+)?\.json$/.test(name),
  ))
  const receipts = receiptPaths.map((filePath) => JSON.parse(readFileSync(filePath, "utf8")))
  const mergedReceipt = mergeUnitExecutionReceipts(receipts, {
    expectedShards,
    planHash: plan.plan_hash,
  })
  mkdirSync(dirname(resolve(outputReceipt)), { recursive: true })
  writeFileSync(resolve(outputReceipt), `${JSON.stringify(mergedReceipt, null, 2)}\n`)

  if (outputBlobsDir) {
    const resolvedBlobsDir = resolve(outputBlobsDir)
    mkdirSync(resolvedBlobsDir, { recursive: true })
    const blobPaths = selectedDirs.flatMap((dir) => collectFilesRecursive(
      dir,
      (_full, name) => name.endsWith(".blob"),
    ))
    for (const blobPath of blobPaths) {
      copyFileSync(blobPath, resolve(resolvedBlobsDir, basename(blobPath)))
    }
  }

  let mergedCoverageFiles = 0
  if (!skipCoverage) {
    const coveragePaths = selectedDirs.flatMap((dir) => collectFilesRecursive(
      dir,
      (_full, name) => name === "coverage-final.json",
    ))
    if (coveragePaths.length !== expectedShards) {
      throw new Error(`expected ${expectedShards} shard coverage-final.json report(s), found ${coveragePaths.length}`)
    }
    const reports = coveragePaths.map((filePath) => JSON.parse(readFileSync(filePath, "utf8")))
    const mergedCoverage = mergeIstanbulCoverageReports(reports, { root })
    mkdirSync(dirname(resolve(outputCoverage)), { recursive: true })
    writeFileSync(resolve(outputCoverage), JSON.stringify(mergedCoverage))
    mergedCoverageFiles = Object.keys(mergedCoverage).length
  }

  return {
    shards: expectedShards,
    selectedFiles: mergedReceipt.selected_files,
    coverageFiles: mergedCoverageFiles,
  }
}

function parseArgs(argv) {
  const args = { skipCoverage: false, runId: null, maxAttempt: null, outputBlobsDir: null }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === "--skip-coverage") args.skipCoverage = true
    else if (flag === "--shards-dir") args.shardsDir = argv[++index]
    else if (flag === "--expected-shards") args.expectedShards = Number(argv[++index])
    else if (flag === "--run-id") args.runId = argv[++index]
    else if (flag === "--max-attempt") args.maxAttempt = Number(argv[++index])
    else if (flag === "--plan") args.planFile = argv[++index]
    else if (flag === "--output-receipt") args.outputReceipt = argv[++index]
    else if (flag === "--output-coverage") args.outputCoverage = argv[++index]
    else if (flag === "--output-blobs-dir") args.outputBlobsDir = argv[++index]
    else throw new Error(`unknown or incomplete merge-unit-coverage option: ${flag}`)
  }
  return args
}

export function runCli(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  if (!args.shardsDir || !args.planFile || !args.outputReceipt || !args.expectedShards) {
    throw new Error("--shards-dir, --expected-shards, --plan, and --output-receipt are required")
  }
  if (!args.skipCoverage && !args.outputCoverage) {
    throw new Error("--output-coverage is required unless --skip-coverage is set")
  }
  const plan = JSON.parse(readFileSync(resolve(args.planFile), "utf8"))
  const summary = mergeUnitShardDirectory({
    shardsDir: args.shardsDir,
    expectedShards: args.expectedShards,
    plan,
    outputReceipt: args.outputReceipt,
    outputCoverage: args.outputCoverage,
    outputBlobsDir: args.outputBlobsDir,
    runId: args.runId,
    maxAttempt: args.maxAttempt,
    skipCoverage: args.skipCoverage,
  })
  process.stdout.write(
    `Merged ${summary.shards} unit shard(s): ${summary.selectedFiles} files`
      + (args.skipCoverage ? " (coverage skipped).\n" : `, ${summary.coverageFiles} Istanbul coverage entries.\n`),
  )
  return summary
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runCli()
}
