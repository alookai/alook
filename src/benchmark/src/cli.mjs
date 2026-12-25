import { seedLoadtest } from './loadtest/seed.mjs'
import { runLoadtest } from './loadtest/runner.mjs'
import { parseLoadtestFlags, SEED_FLAG_SPEC, LOAD_FLAG_SPEC } from './loadtest/cli-args.mjs'
import { seedRouteBench, teardownRouteBench } from './route-bench/seeder.mjs'
import { runRouteBench } from './route-bench/runner.mjs'
import {
  parseRouteBenchRunArgs,
  parseRouteBenchSeedArgs,
  parseRouteBenchTeardownArgs,
} from './route-bench/cli-args.mjs'
import { seedScrollBench, teardownScrollBench } from './scroll-bench/seeder.mjs'
import { runScrollBench } from './scroll-bench/runner.mjs'
import {
  parseScrollBenchRunArgs,
  parseScrollBenchSeedArgs,
  parseScrollBenchTeardownArgs,
} from './scroll-bench/cli-args.mjs'
import { parseVideoBenchArgs, runVideoBench } from './video-bench/runner.mjs'

async function main(args) {
  const [command] = args
  if (command === 'seed-loadtest') {
    const options = parseLoadtestFlags(args.slice(1), SEED_FLAG_SPEC)
    const summary = await seedLoadtest(options)
    console.log(JSON.stringify(summary))
  } else if (command === 'load') {
    const options = parseLoadtestFlags(args.slice(1), LOAD_FLAG_SPEC)
    const { report, outDir } = await runLoadtest(options)
    console.log(JSON.stringify({
      runId: report.runId,
      scenario: report.scenario.id,
      outDir,
      httpSucceeded: report.http.succeeded,
      httpFailed: report.http.failed,
      httpP95Ms: report.http.ackMs.p95,
      wsConnected: report.ws.connectedSubscribers,
      wsDeliveryRate: report.ws.deliveryRate,
      wsP95Ms: report.ws.receiveMs.p95,
      wsDrops: report.ws.unexpectedDrops,
      browserConnected: report.browser.connectedProbes,
      browserVisibleP95Ms: report.browser.visibleMs.p95,
    }))
  } else if (command === 'seed-route-bench') {
    const options = parseRouteBenchSeedArgs(args.slice(1))
    const summary = await seedRouteBench(options)
    console.log(JSON.stringify(summary))
  } else if (command === 'teardown-route-bench') {
    const options = parseRouteBenchTeardownArgs(args.slice(1))
    const summary = await teardownRouteBench(options)
    console.log(JSON.stringify(summary))
  } else if (command === 'route-bench') {
    const options = parseRouteBenchRunArgs(args.slice(1))
    const { report, outDir } = await runRouteBench(options)
    console.log(JSON.stringify({
      runId: report.runId,
      scale: report.config.scale,
      baseUrl: report.config.baseUrl,
      outDir,
      attempted: report.totals.attempted,
      succeeded: report.totals.succeeded,
      failed: report.totals.failed,
      pageErrors: report.totals.pageErrors,
      peakJsHeapUsedMb: report.resources.peakJsHeapUsedMb,
      peakDomNodes: report.resources.peakDomNodes,
      budgetPassed: report.budget?.passed ?? true,
      budgetViolations: report.budget?.violations?.length ?? 0,
    }))
    if (
      report.totals.failed > 0
      || report.totals.pageErrors > 0
      || (options.enforceBudget && report.budget && !report.budget.passed)
    ) {
      process.exitCode = 1
    }
  } else if (command === 'seed-scroll-bench') {
    const options = parseScrollBenchSeedArgs(args.slice(1))
    const summary = await seedScrollBench(options)
    console.log(JSON.stringify(summary))
  } else if (command === 'teardown-scroll-bench') {
    const options = parseScrollBenchTeardownArgs(args.slice(1))
    const summary = await teardownScrollBench(options)
    console.log(JSON.stringify(summary))
  } else if (command === 'scroll-bench') {
    const options = parseScrollBenchRunArgs(args.slice(1))
    const { report, outDir } = await runScrollBench(options)
    console.log(JSON.stringify({
      runId: report.runId,
      baseUrl: report.config.baseUrl,
      channelId: report.config.channelId,
      outDir,
      attempted: report.totals.attempted,
      succeeded: report.totals.succeeded,
      failed: report.totals.failed,
      pageErrors: report.totals.pageErrors,
      traceDataLossOccurred: report.profiling.traceDataLossOccurred,
      budgetPassed: report.budget?.passed ?? true,
      budgetViolations: report.budget?.violations?.length ?? 0,
    }))
    if (
      report.totals.failed > 0
      || report.totals.pageErrors > 0
      || (options.enforceBudget && report.budget && !report.budget.passed)
    ) {
      process.exitCode = 1
    }
  } else if (command === 'video-bench') {
    const options = parseVideoBenchArgs(args.slice(1))
    const { report, markdown, outDir } = await runVideoBench(options)
    console.log(markdown)
    console.error(`[video-bench] Saved report.json and summary.md to ${outDir}`)
    if ((report.totals?.pageErrors ?? 0) > 0) {
      process.exitCode = 1
    }
  } else {
    console.log(
      'Usage: node src/cli.mjs seed-loadtest | load | seed-route-bench | teardown-route-bench | route-bench '
      + '| seed-scroll-bench | teardown-scroll-bench | scroll-bench | video-bench [OPTIONS]',
    )
    if (command && command !== 'help' && command !== '--help') process.exitCode = 1
  }
}

main(process.argv.slice(2)).then(() => { process.exit(process.exitCode ?? 0) }, error => { console.error(error.message); process.exit(1) })
