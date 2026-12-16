import { readFile, writeFile } from 'node:fs/promises'
import { loadConfig } from './config.mjs'
import { prepareFixture } from './client.mjs'
import { runBrowserBenchmark } from './browser-runner.mjs'
import { browserSummary, browserMarkdown } from './browser-report.mjs'
import { runBenchmark } from './runner.mjs'
import { summarize, markdown } from './report.mjs'
import { compareReports, comparisonMarkdown } from './compare.mjs'
import { generateAdapter } from './adapter.mjs'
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

async function main(args) {
  const [command, path, third] = args
  if (command === 'run' || command === 'calibrate') {
    const config = await loadConfig(path)
    const report = await (command === 'run' ? runBrowserBenchmark : runBenchmark)(config)
    console.log(JSON.stringify({ runId: report.runId, output: config.outDir, groups: report.groups.length, db: report.db.status }))
  } else if (command === 'compare') {
    const base = JSON.parse(await readFile(`${path}/summary.json`, 'utf8'))
    const head = JSON.parse(await readFile(`${third}/summary.json`, 'utf8'))
    const report = compareReports(base, head)
    await writeFile(`${third}/comparison.json`, JSON.stringify(report, null, 2))
    await writeFile(`${third}/comparison.md`, comparisonMarkdown(report))
    console.log(JSON.stringify({ output: `${third}/comparison.md`, sameVersionControl: report.sameVersionControl }))
  } else if (command === 'setup') {
    const config = await loadConfig(path)
    if (config.fixture.serverId || config.fixture.channelId) throw new Error('Fixture already references a server/channel; setup will not overwrite it')
    await prepareFixture(config, true)
    const { resolve, dirname } = await import('node:path')
    await writeFile(resolve(dirname(path), config.fixtureFile), JSON.stringify(config.fixture, null, 2), { mode: 0o600 })
    console.log(JSON.stringify({ serverId: config.fixture.serverId, channelId: config.fixture.channelId }))
  } else if (command === 'accounts') {
    const [baseUrl, output, countArg = '100'] = args.slice(1)
    const url = new URL(baseUrl)
    const count = Number(countArg)
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Automatic dev account creation requires a local target')
    if (!Number.isInteger(count) || count < 2 || count > 1000 || !process.env.BENCHMARK_PASSWORD) throw new Error('Set BENCHMARK_PASSWORD and count 2..1000')
    const { randomUUID } = await import('node:crypto')
    const stamp = randomUUID().slice(0, 8)
    const accounts = []
    for (let i = 0; i < count; i++) {
      const response = await fetch(new URL('/api/auth/sign-up/email', url), {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url.origin },
        body: JSON.stringify({ name: `bench-${stamp}-${i}`, email: `bench-${stamp}-${i}@alook.test`, password: process.env.BENCHMARK_PASSWORD }),
        signal: AbortSignal.timeout(30000), redirect: 'error',
      })
      if (!response.ok) throw new Error(`Account creation ${i} failed (${response.status}); partial fixture retained`)
      const data = await response.json()
      const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).filter(value => !value.startsWith('is_new_signup=')).join('; ')
      if (!cookie || !data.user?.id) throw new Error('Sign-up did not return an authenticated fixture')
      accounts.push({ userId: data.user.id, cookie })
      await writeFile(output, JSON.stringify({ accounts }, null, 2), { mode: 0o600 })
    }
    console.log(JSON.stringify({ accounts: accounts.length, fixture: output }))
  } else if (command === 'adapter') {
    if (!path || !third) throw new Error('adapter requires target Worker entry and generated output path')
    await generateAdapter(path, third)
    console.log('Generated test-only Worker entry; run it with the target runtime/configuration.')
  } else if (command === 'report') {
    const metadata = JSON.parse(await readFile(`${path}/metadata.json`, 'utf8'))
    const isBrowser = metadata.kind === 'browser-user-operation'
    const samples = (await readFile(`${path}/${isBrowser ? 'operations' : 'samples'}.jsonl`, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    const telemetry = []
    const ownedIds = new Set(samples.flatMap(sample => isBrowser ? sample.requests.map(r => r.id) : [sample.requestId, sample.history?.requestId].filter(Boolean)))
    if (third) {
      for (const line of (await readFile(third, 'utf8')).split('\n')) {
        const start = line.indexOf('{')
        if (start < 0) continue
        try {
          const event = JSON.parse(line.slice(start))
          if (event.benchmark === 1 && ownedIds.has(event.requestId) && ['d1', 'request-start', 'response', 'request-complete'].includes(event.kind)) telemetry.push(event)
        } catch {}
      }
    }
    const report = (isBrowser ? browserSummary : summarize)(samples, metadata, telemetry)
    await writeFile(`${path}/db.jsonl`, telemetry.map(event => JSON.stringify(event)).join('\n') + '\n')
    await writeFile(`${path}/summary.json`, JSON.stringify(report, null, 2))
    await writeFile(`${path}/summary.md`, (isBrowser ? browserMarkdown : markdown)(report))
    console.log(JSON.stringify({ db: report.db.status, calls: report.db.executionCalls, completed: report.db.completedRequests, expected: report.db.expectedRequests }))
  } else if (command === 'seed-loadtest') {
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
    }))
    if (report.totals.failed > 0 || report.totals.pageErrors > 0) {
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
    }))
    if (report.totals.failed > 0 || report.totals.pageErrors > 0) {
      process.exitCode = 1
    }
  } else {
    console.log('Usage: node src/cli.mjs run CONFIG | calibrate CONFIG | compare BASE_ARTIFACT_DIR HEAD_ARTIFACT_DIR | setup CONFIG | accounts LOCAL_URL FIXTURE_FILE [COUNT] | adapter TARGET_ENTRY OUTPUT | report ARTIFACT_DIR [WORKER_LOG_JSONL] | seed-loadtest [OPTIONS] | load [OPTIONS] | seed-route-bench [OPTIONS] | teardown-route-bench [OPTIONS] | route-bench [OPTIONS] | seed-scroll-bench [OPTIONS] | teardown-scroll-bench [OPTIONS] | scroll-bench [OPTIONS]')
    if (command && command !== 'help' && command !== '--help') process.exitCode = 1
  }
}

main(process.argv.slice(2)).then(() => { process.exit(process.exitCode ?? 0) }, error => { console.error(error.message); process.exit(1) })
