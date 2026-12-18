import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { walkMatchingFiles } from '../config.mjs'
import { analyzeCssTree } from '../analyzers/css.mjs'
import { analyzeSourceTree } from '../analyzers/source.mjs'
import { analyzeSurfaceCoverage } from '../analyzers/surface-inventory.mjs'
import { buildReport, formatHazardBreakdown, markdownReport } from './report.mjs'

export function discoverSelfTests(root, dirs = []) {
  const files = []
  for (const dir of dirs) {
    files.push(
      ...walkMatchingFiles(root, dir, relPath => relPath.endsWith('.test.mjs'))
        .map(relPath => resolve(root, relPath)),
    )
  }
  return [...new Set(files)].sort()
}

function argValue(args, flag, fallback = null) {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback
}

function parseMaxWarnings(args) {
  let maxWarnings = null
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    let raw
    if (arg === '--max-warnings') {
      raw = i + 1 < args.length ? args[++i] : undefined
    } else if (arg.startsWith('--max-warnings=')) {
      raw = arg.slice('--max-warnings='.length)
    } else {
      continue
    }
    if (typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
      throw new Error(`Invalid --max-warnings value: ${JSON.stringify(raw ?? '')} (expected a non-negative integer)`)
    }
    maxWarnings = Number(raw)
  }
  return maxWarnings
}

export async function runUiPerfCheck(config, cliArgs = process.argv.slice(2)) {
  const { root } = config
  if (cliArgs.includes('--help')) {
    console.log(
      config.report?.usage ?? (
        `Usage: ui-perf-check [--target-root <dir>] [--static-only | --runtime --web-url <http://localhost:PORT>] [--out-dir <dir>] [--require-complete] [--max-warnings <N>] [--skip-self-tests]\n` +
        `Runs checker self-tests, static CSS/TSX engine-defect scans, and optional Chrome CDP Trace + scaling + leak probes.\n` +
        `Writes report.json and report.md into ${config.outputDir}/ (or --out-dir).`
      ),
    )
    return 0
  }

  const targetRoot = resolve(argValue(cliArgs, '--target-root', root))
  const outDir = resolve(argValue(cliArgs, '--out-dir', resolve(root, config.outputDir)))
  const staticOnly = cliArgs.includes('--static-only')
  const runRuntime = !staticOnly && cliArgs.includes('--runtime')
  const webUrl = argValue(cliArgs, '--web-url', process.env.WEB_URL || 'http://localhost:3000')
  const requireComplete = cliArgs.includes('--require-complete')
  const skipSelfTests = cliArgs.includes('--skip-self-tests')

  mkdirSync(outDir, { recursive: true })
  for (const f of ['report.json', 'report.md', 'failure.json']) {
    rmSync(join(outDir, f), { force: true })
  }

  try {
    const maxWarnings = parseMaxWarnings(cliArgs)

    if (!skipSelfTests) {
      const selfTests = discoverSelfTests(root, config.selfTestDirs)
      if (selfTests.length > 0) {
        const isCi = Boolean(process.env.CI && process.env.CI !== '0' && process.env.CI !== 'false')
        const selfTestArgs = ['--test', '--test-concurrency=1', ...(isCi ? ['--test-reporter=dot'] : []), ...selfTests]
        const check = spawnSync(process.execPath, selfTestArgs, { cwd: root, stdio: 'inherit' })
        if (check.error || check.status !== 0) {
          throw new Error('UI perf checker self-tests failed', { cause: check.error })
        }
      }
    }

    let head = 'unknown'
    try {
      head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: targetRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
    } catch {}

    const css = analyzeCssTree(targetRoot, null, config.css)
    const source = analyzeSourceTree(targetRoot, null, config.source)
    let runtime = null
    if (runRuntime) {
      if (typeof config.runtime?.run !== 'function') {
        throw new Error('Runtime probe requested (--runtime), but config.runtime.run is not configured')
      }
      runtime = await config.runtime.run({ root, targetRoot, webUrl, config })
    }

    const hasSurfaceInventory = Boolean(
      config.surfaceInventory?.manifestPath ||
      (config.surfaceInventory?.overlayRoots?.length ?? 0) > 0 ||
      config.surfaceInventory?.appRouterRoot ||
      config.surfaceInventory?.routeModuleFile,
    )
    const surfaceInventory = hasSurfaceInventory
      ? analyzeSurfaceCoverage(targetRoot, {
          ...config.surfaceInventory,
          declaredRuntimeSurfaces: config.declaredSurfaces,
          coveredRuntimeSurfaces: runtime ? runtime.surfaceCoverage.covered : null,
        })
      : null

    const report = buildReport({
      head,
      css,
      source,
      surfaceInventory,
      runtime,
      declaredSurfaces: config.declaredSurfaces,
      limitations: config.report?.limitations,
      extraRuntimeHazards: config.report?.extraRuntimeHazards,
    })
    const md = markdownReport(report, config.report)
    writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    writeFileSync(join(outDir, 'report.md'), md)

    const warningGateExceeded = maxWarnings !== null && report.summary.warningHazards > maxWarnings
    console.log(JSON.stringify({
      outcome: report.outcome,
      head,
      ...report.summary,
      ...(maxWarnings !== null ? { maxWarnings, warningGateExceeded } : {}),
      reportMd: join(outDir, 'report.md'),
    }, null, 2))

    const breakdown = formatHazardBreakdown(report)
    if (breakdown.length > 0) {
      console.log(`Hazards (${report.summary.errorHazards} errors, ${report.summary.warningHazards} warnings):`)
      const emitGha = process.env.GITHUB_ACTIONS === 'true'
      for (const line of breakdown) {
        console.log(`  ${line}`)
        if (emitGha) {
          const level = line.startsWith('[WARNING] ') ? 'warning' : 'error'
          const escaped = line.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
          console.log(`::${level} title=ui-perf-check::${escaped}`)
        }
      }
    }

    const fail =
      report.outcome === 'failed' ||
      warningGateExceeded ||
      (requireComplete && report.surfaceCoverage.uncovered.length > 0)
    return fail ? 1 : 0
  } catch (err) {
    writeFileSync(join(outDir, 'failure.json'), JSON.stringify({ error: String(err?.stack ?? err) }, null, 2))
    console.error(err)
    return 1
  }
}
