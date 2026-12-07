import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'
import { analyzeCssTree } from './css-analyzer.mjs'
import { analyzeSourceTree } from './source-analyzer.mjs'
import { analyzeSurfaceCoverage } from './surface-inventory.mjs'
import { ALL_DECLARED_SURFACES, runRuntimeProbe } from './runtime-probe.mjs'
import { buildReport, markdownReport } from './report.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const args = process.argv.slice(2)

if (args.includes('--help')) {
  console.log(
    'Usage: node scripts/ui-perf-check/run.mjs [--target-root <dir>] [--runtime --web-url <http://localhost:PORT>] [--out-dir <dir>] [--require-complete] [--skip-self-tests]\n' +
    'Runs checker self-tests, static CSS/TSX engine-defect scans, and optional Chrome CDP Trace + scaling + leak probes.\n' +
    'Writes report.json and report.md into .ci/ui-perf-check/ (or --out-dir).',
  )
  process.exit(0)
}

function argValue(flag, fallback = null) {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback
}

const targetRoot = resolve(argValue('--target-root', root))
const outDir = resolve(argValue('--out-dir', resolve(root, '.ci/ui-perf-check')))
const runRuntime = args.includes('--runtime')
const webUrl = argValue('--web-url', process.env.WEB_URL || 'http://localhost:3000')
const requireComplete = args.includes('--require-complete')
const skipSelfTests = args.includes('--skip-self-tests')

mkdirSync(outDir, { recursive: true })
for (const f of ['report.json', 'report.md', 'failure.json']) {
  rmSync(join(outDir, f), { force: true })
}

try {
  if (!skipSelfTests) {
    const selfTests = readdirSync(new URL('./', import.meta.url))
      .filter(f => f.endsWith('.test.mjs'))
      .map(f => fileURLToPath(new URL(f, import.meta.url)))
    const check = spawnSync(process.execPath, ['--test', ...selfTests], { cwd: root, stdio: 'inherit' })
    if (check.error || check.status !== 0) {
      throw new Error('UI perf checker self-tests failed', { cause: check.error })
    }
  }

  let head = 'unknown'
  try {
    head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: targetRoot, encoding: 'utf8' }).trim()
  } catch {}

  const css = analyzeCssTree(targetRoot)
  const source = analyzeSourceTree(targetRoot)
  const runtime = runRuntime ? await runRuntimeProbe({ root, webUrl }) : null
  const surfaceInventory = analyzeSurfaceCoverage(targetRoot, {
    declaredRuntimeSurfaces: ALL_DECLARED_SURFACES,
    coveredRuntimeSurfaces: runtime ? runtime.surfaceCoverage.covered : null,
  })

  const report = buildReport({ head, css, source, surfaceInventory, runtime })
  const md = markdownReport(report)
  writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  writeFileSync(join(outDir, 'report.md'), md)

  console.log(JSON.stringify({
    outcome: report.outcome,
    head,
    ...report.summary,
    reportMd: join(outDir, 'report.md'),
  }, null, 2))

  const fail =
    report.outcome === 'failed' ||
    (requireComplete && report.surfaceCoverage.uncovered.length > 0)
  process.exitCode = fail ? 1 : 0
} catch (err) {
  writeFileSync(join(outDir, 'failure.json'), JSON.stringify({ error: String(err?.stack ?? err) }, null, 2))
  console.error(err)
  process.exitCode = 1
}
