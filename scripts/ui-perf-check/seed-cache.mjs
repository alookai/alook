#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const UI_PERF_SEED_CACHE_VERSION = 2

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

const SEED_INPUT_FILES = [
  'src/shared/src/business-schema-version.ts',
  'src/api/wrangler.toml',
  'scripts/ci/runners/write-ui-fixture-env.mjs',
  'scripts/ui-perf-check/probes/dataset-seeder.mjs',
  'scripts/ui-perf-check/probes/work-threads-probe.mjs',
  'scripts/ui-perf-check/probes/work-threads-stream-probe.mjs',
]

function collectFilesRecursive(directory, out = []) {
  if (!existsSync(directory)) return out
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const fullPath = resolve(directory, entry.name)
    if (entry.isDirectory()) collectFilesRecursive(fullPath, out)
    else if (entry.isFile()) out.push(fullPath)
  }
  return out
}

export function resolveDependencyVersion(root, packageName) {
  const manifestPath = resolve(root, 'src/web/node_modules', packageName, 'package.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`UI perf seed hash dependency manifest missing: src/web/node_modules/${packageName}/package.json`)
  }
  const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (typeof pkg?.version !== 'string' || !pkg.version.trim()) {
    throw new Error(`UI perf seed hash dependency version missing: src/web/node_modules/${packageName}/package.json`)
  }
  return pkg.version.trim()
}

export function computeUiPerfSeedHash(root = REPO_ROOT) {
  const hash = createHash('sha256')
  hash.update(`ui-perf-seed-v${UI_PERF_SEED_CACHE_VERSION}\0`)
  for (const dep of ['wrangler', 'better-auth']) {
    hash.update(`${dep}@${resolveDependencyVersion(root, dep)}\0`)
  }
  const files = [
    ...SEED_INPUT_FILES.map(rel => resolve(root, rel)),
    ...collectFilesRecursive(resolve(root, 'src/web/migrations')),
  ]
  for (const file of files) {
    const rel = relative(root, file).replaceAll('\\', '/')
    if (!existsSync(file)) throw new Error(`UI perf seed hash input missing: ${rel}`)
    hash.update(rel).update('\0').update(readFileSync(file)).update('\0')
  }
  return hash.digest('hex')
}

export function seedSnapshotPaths(cacheDir, hash) {
  const dir = resolve(cacheDir, `ui-perf-d1-state-${hash}`)
  return {
    dir,
    state: resolve(dir, 'state'),
    ready: resolve(dir, 'ready.json'),
  }
}

export function restoreUiPerfSeedSnapshot({
  root = REPO_ROOT,
  cacheDir,
  stateDir = resolve(root, 'src/web/.wrangler/state'),
  hash = computeUiPerfSeedHash(root),
}) {
  const paths = seedSnapshotPaths(cacheDir, hash)
  if (!existsSync(paths.ready) || !existsSync(resolve(paths.state, 'v3/d1'))) {
    return { restored: false, reason: 'cache_miss', hash, dir: paths.dir }
  }
  let sentinel
  try {
    sentinel = JSON.parse(readFileSync(paths.ready, 'utf8'))
  } catch {
    return { restored: false, reason: 'invalid_sentinel', hash, dir: paths.dir }
  }
  if (sentinel?.version !== UI_PERF_SEED_CACHE_VERSION || sentinel?.hash !== hash) {
    return { restored: false, reason: 'sentinel_mismatch', hash, dir: paths.dir }
  }
  rmSync(stateDir, { recursive: true, force: true })
  cpSync(paths.state, stateDir, { recursive: true })
  return { restored: true, reason: 'hit', hash, dir: paths.dir }
}

export function saveUiPerfSeedSnapshot({
  root = REPO_ROOT,
  cacheDir,
  stateDir = resolve(root, 'src/web/.wrangler/state'),
  hash = computeUiPerfSeedHash(root),
}) {
  const d1Dir = resolve(stateDir, 'v3/d1')
  if (!existsSync(d1Dir)) {
    throw new Error(`Cannot save UI perf seed snapshot without D1 state at ${d1Dir}`)
  }
  const paths = seedSnapshotPaths(cacheDir, hash)
  rmSync(paths.dir, { recursive: true, force: true })
  mkdirSync(paths.dir, { recursive: true })
  cpSync(stateDir, paths.state, { recursive: true })
  writeFileSync(paths.ready, `${JSON.stringify({ version: UI_PERF_SEED_CACHE_VERSION, hash })}\n`, 'utf8')
  return { saved: true, hash, dir: paths.dir }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const command = process.argv[2] ?? 'hash'
  if (command === 'hash') {
    process.stdout.write(`${computeUiPerfSeedHash()}\n`)
  } else {
    console.error(`Unknown command: ${command}. Expected: hash`)
    process.exit(1)
  }
}
